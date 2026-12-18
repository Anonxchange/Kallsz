"""
Industrial-Grade Real-Time RVC WebSocket Worker (FastAPI + PyTorch CUDA)
Streams 16kHz PCM16 mic chunks -> real-time RVC voice conversion -> 8kHz G.711 mu-law.

Upgrades matching professional real-time RVC systems (w-okada/voice-changer, RVC-Project):
1. Multi-user bounded LRU RVC model pool (`RVC_MAX_LOADED_MODELS`) with per-model locks and
   CUDA cache cleanup on eviction so concurrent calls with different voices never thrash disk loads.
2. Server-side VAD + speech-band RMS silence gate with hangover tail (`RVC_VAD_ENABLED`,
   `RVC_SILENCE_DB`, `RVC_VAD_HANGOVER_HOPS`, optional Silero VAD) to skip GPU inference on silence,
   drain SOLA tail cleanly, and emit subtle telephony comfort noise.
3. Native-sample-rate GPU/Torch SOLA (`F.conv1d` normalized cross-correlation @ 32k/40k/48kHz)
   emitting an exact fixed hop length every frame before downsampling to 8kHz (zero timing drift).
4. Fixed-length window padding (`FIXED_WINDOW_SAMPLES`) on `flush`/`soft_flush` so HuBERT/RMVPE/NetG
   receive consistent tensor shapes without CUDA allocator thrashing.
5. Stateful 80Hz input high-pass filter (prevents F0 octave drops from mic rumble/DC), direct
   in-memory `vc.pipeline` / `infer_array` inference with per-session `rmsMixRate`, `fcpe`/`rmvpe_onnx`
   fallback handling, and 85-3550Hz telephony bandpass + soft limiter before G.711 mu-law encoding.
6. Compact `"SVC2"` binary WebSocket framing, silent CUDA/RMVPE warm-up on `config`, soft/hard flush,
   barge-in reset, and queue-depth backlog shedding.
"""

from __future__ import annotations

import asyncio
import base64
import gc
import hmac
import inspect
import json
import logging
import os
import re
import struct
import sys
import tempfile
import threading
import time
import wave
from collections import OrderedDict
from dataclasses import dataclass, field
from math import gcd
from pathlib import Path
from typing import Any, Optional

import numpy as np
import torch
import torch.nn.functional as F
import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from scipy.signal import butter, resample_poly, sosfilt, sosfilt_zi

app = FastAPI(title="Kall Real-Time RVC Worker (Industrial)")
logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("rvc-worker")

RVC_MODELS_DIR = Path(os.getenv("RVC_MODELS_DIR", "./models"))
RVC_DEFAULT_MODEL = os.getenv("RVC_MODEL_PATH", "")
RVC_DEFAULT_INDEX = os.getenv("RVC_INDEX_PATH", "")
RVC_API_KEY = os.getenv("RVC_API_KEY", "").strip()
RVC_DEVICE = os.getenv("RVC_DEVICE", "cuda:0" if torch.cuda.is_available() else "cpu")
RVC_F0_METHOD = os.getenv("RVC_F0_METHOD", "rmvpe")
RVC_F0_UP_KEY = int(os.getenv("RVC_F0_UP_KEY", "0"))
RVC_INDEX_RATE = float(os.getenv("RVC_INDEX_RATE", "0.5"))
RVC_PROTECT = float(os.getenv("RVC_PROTECT", "0.33"))
RVC_RMS_MIX_RATE = max(0.0, min(1.0, float(os.getenv("RVC_RMS_MIX_RATE", "0.25"))))
RVC_MAX_CONCURRENCY = max(1, int(os.getenv("RVC_MAX_CONCURRENCY", "1")))
RVC_MAX_PENDING_HOPS = max(1, int(os.getenv("RVC_MAX_PENDING_HOPS", "3")))
RVC_MAX_LOADED_MODELS = max(1, int(os.getenv("RVC_MAX_LOADED_MODELS", "4")))
RVC_LAZY_LOAD = os.getenv("RVC_LAZY_LOAD", "false").lower() in ("1", "true", "yes")

# VAD & Silence Gate configuration
RVC_VAD_ENABLED = os.getenv("RVC_VAD_ENABLED", "true").lower() in ("1", "true", "yes")
RVC_SILENCE_DB = float(os.getenv("RVC_SILENCE_DB", "-45.0"))
RVC_VAD_HANGOVER_HOPS = max(0, int(os.getenv("RVC_VAD_HANGOVER_HOPS", "3")))
RVC_COMFORT_NOISE_DB = float(os.getenv("RVC_COMFORT_NOISE_DB", "-64.0"))

# Sliding window parameters @ 16kHz mono PCM16 input
INPUT_SR = 16000
BLOCK_SAMPLES = int(os.getenv("RVC_BLOCK_SAMPLES", "1600"))            # 100ms new audio per inference hop
CONTEXT_SAMPLES = int(os.getenv("RVC_CONTEXT_SAMPLES", "6400"))        # 400ms left context for smooth pitch/formants
EXTRA_RIGHT_SAMPLES = int(os.getenv("RVC_EXTRA_RIGHT_SAMPLES", "640")) # 40ms lookahead right context
FIXED_WINDOW_SAMPLES = CONTEXT_SAMPLES + BLOCK_SAMPLES + EXTRA_RIGHT_SAMPLES

# Native-sample-rate SOLA parameters (milliseconds -> scaled dynamically by RVC target SR)
RVC_SOLA_MS = max(4.0, min(40.0, float(os.getenv("RVC_SOLA_MS", "10.0"))))
RVC_SOLA_SEARCH_MS = max(2.0, min(25.0, float(os.getenv("RVC_SOLA_SEARCH_MS", "8.0"))))

ALLOWED_F0_METHODS = ("rmvpe", "rmvpe_onnx", "fcpe", "crepe", "pm", "harvest")

# Pre-computed SOS filters (zero extra dependencies)
_INPUT_HPF_SOS = butter(2, 80.0, btype="highpass", fs=INPUT_SR, output="sos")
_SPEECH_BAND_SOS_16K = butter(2, [300.0, 3400.0], btype="bandpass", fs=INPUT_SR, output="sos")
_TELEPHONY_BPF_SOS_8K = butter(4, [85.0, 3550.0], btype="bandpass", fs=8000, output="sos")


@dataclass
class CachedRvcModel:
    model_key: str
    model_name: str
    pth_path: str
    idx_path: str
    engine: Any
    lock: threading.Lock = field(default_factory=threading.Lock)
    last_used: float = field(default_factory=time.time)


_model_pool: OrderedDict[str, CachedRvcModel] = OrderedDict()
_pool_lock = threading.Lock()
_model_load_lock = asyncio.Lock()
_infer_semaphore = asyncio.Semaphore(RVC_MAX_CONCURRENCY)

_silero_vad_model: Optional[Any] = None
_silero_vad_checked = False
_silero_vad_lock = threading.Lock()


def verify_bearer_token(auth_header: Optional[str]) -> bool:
    if not RVC_API_KEY:
        return False
    if not auth_header or not auth_header.startswith("Bearer "):
        return False
    provided = auth_header[7:].strip()
    return hmac.compare_digest(provided, RVC_API_KEY)


def pcm16_to_mulaw(pcm: np.ndarray) -> bytes:
    """Pure-NumPy ITU-T G.711 mu-law encoder (Python 3.10+ compatible)."""
    if pcm.size == 0:
        return b""
    samples = pcm.astype(np.int32)
    sign = np.where(samples < 0, 0x80, 0)
    magnitude = np.clip(np.abs(samples), 0, 32767) + 0x84

    exponent = np.zeros_like(magnitude, dtype=np.int32)
    for exp in range(7, 0, -1):
        mask = (magnitude >= (1 << (exp + 7))) & (exponent == 0)
        exponent = np.where(mask, exp, exponent)

    mantissa = (magnitude >> (exponent + 3)) & 0x0F
    mulaw = (~(sign | (exponent << 4) | mantissa)) & 0xFF
    return mulaw.astype(np.uint8).tobytes()


def to_mulaw(samples_float: np.ndarray) -> bytes:
    """Encode float32 [-1.0, 1.0] samples to ITU-T G.711 mu-law."""
    if samples_float.size == 0:
        return b""
    pcm = np.clip(np.round(samples_float * 32767.0), -32768, 32767).astype(np.int16)
    return pcm16_to_mulaw(pcm)


def resample_audio(samples: np.ndarray, src_sr: int, dst_sr: int) -> np.ndarray:
    if src_sr == dst_sr or samples.size == 0:
        return samples.astype(np.float32)
    g = gcd(int(src_sr), int(dst_sr))
    return resample_poly(samples.astype(np.float32), int(dst_sr) // g, int(src_sr) // g).astype(np.float32)


def apply_input_hpf_16k(
    pcm16: np.ndarray,
    hpf_zi: Optional[np.ndarray],
) -> tuple[np.ndarray, np.ndarray]:
    """
    Stateful 80Hz high-pass filter on incoming 16kHz mic PCM16 to remove DC offset,
    desk rumble, and AC hum before HuBERT/RMVPE pitch extraction.
    """
    if pcm16.size == 0:
        zi = hpf_zi if hpf_zi is not None else sosfilt_zi(_INPUT_HPF_SOS) * 0.0
        return pcm16, zi
    x = pcm16.astype(np.float32) / 32768.0
    if hpf_zi is None:
        hpf_zi = sosfilt_zi(_INPUT_HPF_SOS) * float(x[0])
    y, next_zi = sosfilt(_INPUT_HPF_SOS, x, zi=hpf_zi)
    out = np.clip(np.round(y * 32768.0), -32768, 32767).astype(np.int16)
    return out, next_zi


def apply_telephony_postprocess_8k(samples_8k: np.ndarray) -> np.ndarray:
    """
    PSTN/SignalWire telephony conditioning @ 8kHz float32 [-1, 1]:
    - 85-3550Hz 4th-order Butterworth bandpass to remove sub-rumble & Nyquist aliasing
    - Smooth tanh peak limiter so loud plosives/sibilants never harsh-clip in G.711 mu-law.
    """
    if samples_8k.size == 0:
        return samples_8k.astype(np.float32)
    y = samples_8k.astype(np.float32)
    if y.size >= 16:
        y = sosfilt(_TELEPHONY_BPF_SOS_8K, y).astype(np.float32)
    # Soft saturation limiter (nearly linear below 0.65, smoothly caps at +/-0.98)
    drive = 1.08
    y = np.tanh(y * drive) / np.tanh(drive)
    return np.clip(y * 0.98, -0.99, 0.99).astype(np.float32)


def generate_comfort_noise_8k(num_samples: int, noise_db: float = RVC_COMFORT_NOISE_DB) -> np.ndarray:
    """Subtle low-level telephony comfort noise so silenced pauses sound natural, not dead."""
    if num_samples <= 0:
        return np.zeros(0, dtype=np.float32)
    amp = float(10.0 ** (noise_db / 20.0))
    return (np.random.normal(0.0, amp, size=num_samples)).astype(np.float32)


def get_silero_vad_model() -> Optional[Any]:
    """Load Silero VAD lazily if installed in the environment (optional, zero hard requirement)."""
    global _silero_vad_model, _silero_vad_checked
    if _silero_vad_checked:
        return _silero_vad_model
    with _silero_vad_lock:
        if _silero_vad_checked:
            return _silero_vad_model
        _silero_vad_checked = True
        try:
            from silero_vad import load_silero_vad  # type: ignore

            _silero_vad_model = load_silero_vad()
            logger.info("[rvc] Silero VAD loaded for server-side speech gating")
        except Exception:
            _silero_vad_model = None
    return _silero_vad_model


def is_hop_active_speech(
    hop_pcm16: np.ndarray,
    silence_db: float = RVC_SILENCE_DB,
    use_silero: bool = True,
) -> bool:
    """
    Fast server-side VAD + speech-band RMS gate on a 16kHz PCM16 hop.
    1. Rejects frames whose 300-3400Hz speech-band RMS is below `silence_db`.
    2. When `silero_vad` is installed, confirms speech probability on 512-sample subframes.
    """
    if hop_pcm16.size == 0:
        return False
    x = hop_pcm16.astype(np.float32) / 32768.0
    full_rms = float(np.sqrt(np.mean(x * x) + 1e-12))
    full_db = 20.0 * float(np.log10(full_rms + 1e-12))
    if full_db < silence_db:
        return False

    if x.size >= 32:
        speech_band = sosfilt(_SPEECH_BAND_SOS_16K, x)
        band_rms = float(np.sqrt(np.mean(speech_band * speech_band) + 1e-12))
        band_db = 20.0 * float(np.log10(band_rms + 1e-12))
        if band_db < silence_db - 2.0:
            return False

    if use_silero and x.size >= 512:
        vad_model = get_silero_vad_model()
        if vad_model is not None:
            try:
                max_prob = 0.0
                for start in range(0, x.size - 511, 512):
                    frame = torch.from_numpy(x[start : start + 512])
                    prob = float(vad_model(frame, INPUT_SR).item())
                    if prob > max_prob:
                        max_prob = prob
                return max_prob >= 0.35
            except Exception:
                pass
    return True


def _pad_to_fixed_window(window_pcm16: np.ndarray, target_len: int = FIXED_WINDOW_SAMPLES) -> np.ndarray:
    """
    Left-pad short flush windows to a constant length so HuBERT/RMVPE/NetG
    receive uniform tensor shapes without CUDA allocator fragmentation.
    """
    if window_pcm16.size == target_len:
        return window_pcm16
    if window_pcm16.size > target_len:
        return window_pcm16[-target_len:]
    return np.pad(window_pcm16, (target_len - window_pcm16.size, 0), mode="constant")


def sola_stitch_native(
    segment: np.ndarray,
    hop_len: int,
    sola_buf: Optional[np.ndarray],
    sola_len: int,
    search_len: int,
    device: str = "cpu",
) -> tuple[np.ndarray, Optional[np.ndarray]]:
    """
    Native-sample-rate GPU/Torch SOLA (Synchronized Overlap-Add) phase-aligned stitching:
    Uses vectorized `torch.nn.functional.conv1d` normalized cross-correlation over [0..search_len]
    and ALWAYS emits an exact fixed `hop_len` samples (eliminating variable-length timing drift).
    """
    seg = np.asarray(segment, dtype=np.float32).reshape(-1)
    if hop_len <= 0:
        return np.zeros(0, dtype=np.float32), sola_buf

    min_needed = hop_len + sola_len
    if seg.size < min_needed:
        seg = np.pad(seg, (0, min_needed - seg.size), mode="constant")

    if sola_buf is None or sola_buf.size != sola_len:
        return seg[:hop_len].copy(), seg[hop_len : hop_len + sola_len].copy()

    max_search = min(search_len, max(0, seg.size - min_needed))
    best_offset = 0
    ref_rms = float(np.sqrt(np.mean(sola_buf * sola_buf) + 1e-12))

    if max_search > 0 and ref_rms > 1e-3:
        use_cuda = device.startswith("cuda") and torch.cuda.is_available()
        calc_device = torch.device(device) if use_cuda else torch.device("cpu")
        with torch.no_grad():
            search_region = torch.from_numpy(seg[: sola_len + max_search]).to(calc_device).view(1, 1, -1)
            kernel = torch.from_numpy(sola_buf).to(calc_device).view(1, 1, -1)
            corr = F.conv1d(search_region, kernel).view(-1)
            ones = torch.ones_like(kernel)
            energy = F.conv1d(search_region * search_region, ones).view(-1)
            norm_corr = corr / torch.sqrt(energy.clamp_min(1e-12))
            best_offset = int(torch.argmax(norm_corr).item())

    aligned = seg[best_offset : best_offset + min_needed].copy()
    ramp = 0.5 * (1.0 - np.cos(np.linspace(0.0, np.pi, sola_len, dtype=np.float32)))
    aligned[:sola_len] = sola_buf * (1.0 - ramp) + aligned[:sola_len] * ramp

    emitted = aligned[:hop_len].copy()
    next_sola = aligned[hop_len : hop_len + sola_len].copy()
    return emitted, next_sola


def drain_sola_tail_to_8k(sola_buf: Optional[np.ndarray], sola_sr: int) -> np.ndarray:
    """Fade out any remaining native-rate SOLA overlap buffer cleanly and downsample to 8kHz."""
    if sola_buf is None or sola_buf.size == 0 or sola_sr <= 0:
        return np.zeros(0, dtype=np.float32)
    ramp = 0.5 * (1.0 + np.cos(np.linspace(0.0, np.pi, sola_buf.size, dtype=np.float32)))
    faded = (sola_buf.astype(np.float32) * ramp).astype(np.float32)
    return resample_audio(faded, sola_sr, 8000)


def resolve_model_paths(voice_id: str) -> tuple[str, str]:
    if voice_id and voice_id != "default":
        if not re.fullmatch(r"[A-Za-z0-9_-]+", voice_id):
            return "", ""
        candidate_dir = RVC_MODELS_DIR / voice_id
        if candidate_dir.is_dir():
            pths = sorted(candidate_dir.glob("*.pth"))
            idxs = sorted(candidate_dir.glob("*.index"))
            if pths:
                return str(pths[0]), (str(idxs[0]) if idxs else "")
        direct_pth = RVC_MODELS_DIR / f"{voice_id}.pth"
        direct_idx = RVC_MODELS_DIR / f"{voice_id}.index"
        if direct_pth.is_file():
            return str(direct_pth), (str(direct_idx) if direct_idx.is_file() else "")
        return "", ""

    if RVC_DEFAULT_MODEL and Path(RVC_DEFAULT_MODEL).is_file():
        return RVC_DEFAULT_MODEL, RVC_DEFAULT_INDEX

    any_pths = sorted(RVC_MODELS_DIR.glob("*.pth")) if RVC_MODELS_DIR.is_dir() else []
    any_idxs = sorted(RVC_MODELS_DIR.glob("*.index")) if RVC_MODELS_DIR.is_dir() else []
    if any_pths:
        return str(any_pths[0]), (str(any_idxs[0]) if any_idxs else "")

    return "", ""


def _release_rvc_model(entry: CachedRvcModel) -> None:
    """Release an evicted RVC model cleanly and reclaim GPU memory."""
    try:
        vc = getattr(entry.engine, "vc", None)
        if vc is not None:
            for attr in ("net_g", "hubert_model", "pipeline"):
                if hasattr(vc, attr):
                    setattr(vc, attr, None)
        entry.engine = None
    except Exception:
        pass
    gc.collect()
    if torch.cuda.is_available():
        try:
            torch.cuda.empty_cache()
        except Exception:
            pass


def get_or_load_rvc(
    voice_id: str,
    f0_method: str = RVC_F0_METHOD,
    f0_up_key: int = RVC_F0_UP_KEY,
    index_rate: float = RVC_INDEX_RATE,
    protect: float = RVC_PROTECT,
    rms_mix_rate: float = RVC_RMS_MIX_RATE,
) -> CachedRvcModel:
    """
    Bounded multi-user LRU RVC model cache.
    Keeps up to `RVC_MAX_LOADED_MODELS` voices resident in VRAM so concurrent callers
    with different `.pth` voices never thrash disk loads.
    """
    pth_path, idx_path = resolve_model_paths(voice_id)
    if not pth_path:
        raise RuntimeError(
            f"No RVC .pth model found for voiceId={voice_id!r} in {RVC_MODELS_DIR}"
        )

    model_key = f"{pth_path}|{idx_path}"
    with _pool_lock:
        existing = _model_pool.get(model_key)
        if existing is not None:
            _model_pool.move_to_end(model_key)
            existing.last_used = time.time()
            return existing

    from rvc_python.infer import RVCInference  # type: ignore

    logger.info("[rvc] Loading model %s (device=%s, poolSize=%d/%d)", Path(pth_path).name, RVC_DEVICE, len(_model_pool), RVC_MAX_LOADED_MODELS)
    engine = RVCInference(device=RVC_DEVICE)
    engine.load_model(
        pth_path,
        version="v2",
        index_path=idx_path if idx_path and Path(idx_path).is_file() else "",
    )
    _apply_engine_params(engine, f0_method, f0_up_key, index_rate, protect, rms_mix_rate)

    entry = CachedRvcModel(
        model_key=model_key,
        model_name=Path(pth_path).name,
        pth_path=pth_path,
        idx_path=idx_path,
        engine=engine,
    )

    evicted: list[CachedRvcModel] = []
    with _pool_lock:
        # Another thread might have loaded the same model while we were loading
        if model_key in _model_pool:
            _model_pool.move_to_end(model_key)
            _model_pool[model_key].last_used = time.time()
            evicted.append(entry)
            result = _model_pool[model_key]
        else:
            _model_pool[model_key] = entry
            while len(_model_pool) > RVC_MAX_LOADED_MODELS:
                _, oldest = _model_pool.popitem(last=False)
                evicted.append(oldest)
            result = entry

    for old in evicted:
        logger.info("[rvc] Evicting LRU model %s from pool", old.model_name)
        _release_rvc_model(old)

    return result


def _apply_engine_params(
    engine: Any,
    f0_method: str,
    f0_up_key: int,
    index_rate: float,
    protect: float,
    rms_mix_rate: float,
    formant_shift: float = 0.0,
) -> None:
    kwargs: dict[str, Any] = {
        "f0method": f0_method,
        "f0up_key": f0_up_key,
        "index_rate": index_rate,
        "filter_radius": 3,
        "resample_sr": 0,
        "rms_mix_rate": rms_mix_rate,
        "protect": protect,
    }
    try:
        sig = inspect.signature(engine.set_params)
        if "formant_shift" in sig.parameters:
            kwargs["formant_shift"] = formant_shift
    except Exception:
        pass
    engine.set_params(**kwargs)


def _try_in_memory_infer(
    engine: Any,
    window_pcm16: np.ndarray,
    f0_up_key: int,
    f0_method: str,
    index_rate: float,
    protect: float,
    rms_mix_rate: float,
) -> Optional[tuple[np.ndarray, int]]:
    """
    Bypass temp-file disk WAV creation when `rvc_python` exposes `infer_array` or `vc.pipeline`.
    Returns `(float32_audio, sample_rate)` or None to fall back to `infer_file`.
    """
    audio_f32 = window_pcm16.astype(np.float32) / 32768.0

    infer_array_fn = getattr(engine, "infer_array", None)
    if callable(infer_array_fn):
        res = infer_array_fn(audio_f32, INPUT_SR)
        if isinstance(res, tuple) and len(res) == 2:
            arr, sr = res
            arr_f = np.asarray(arr, dtype=np.float32)
            if arr_f.size > 0 and np.max(np.abs(arr_f)) > 2.0:
                arr_f = arr_f / 32768.0
            return arr_f, int(sr)

    vc = getattr(engine, "vc", None)
    pipeline = getattr(vc, "pipeline", None)
    net_g = getattr(vc, "net_g", None)
    hubert = getattr(vc, "hubert_model", None)
    cpt = getattr(vc, "cpt", None)
    tgt_sr = getattr(vc, "tgt_sr", None)
    if vc is not None and pipeline is not None and net_g is not None and hubert is not None and cpt is not None and tgt_sr:
        if_f0 = int(cpt.get("f0", 1)) if isinstance(cpt, dict) else 1
        version = getattr(vc, "version", "v2")
        file_index = getattr(engine, "index_path", "") or ""

        def _invoke_pipeline(method: str) -> Any:
            return pipeline.pipeline(
                hubert,
                net_g,
                0,
                audio_f32,
                "",
                [0, 0, 0],
                f0_up_key,
                method,
                file_index,
                index_rate,
                if_f0,
                3,
                int(tgt_sr),
                0,
                rms_mix_rate,
                version,
                protect,
            )

        try:
            audio_opt = _invoke_pipeline(f0_method)
        except Exception as exc:
            if f0_method in ("rmvpe_onnx", "fcpe"):
                logger.warning("[rvc] f0Method=%s unsupported by installed rvc-python (%s); falling back to rmvpe", f0_method, exc)
                audio_opt = _invoke_pipeline("rmvpe")
            else:
                raise

        if audio_opt is not None:
            arr = np.asarray(audio_opt, dtype=np.float32)
            if arr.size > 0 and np.max(np.abs(arr)) > 2.0:
                arr = arr / 32768.0
            return arr, int(tgt_sr)

    return None


def convert_window_sync(
    cached: CachedRvcModel,
    window_pcm16: np.ndarray,
    keep_tail_samples_16k: int,
    right_trim_samples_16k: int,
    sola_buf_native: Optional[np.ndarray],
    sola_sr: int,
    f0_up_key: int,
    f0_method: str,
    index_rate: float,
    protect: float,
    rms_mix_rate: float,
    formant_shift: float = 0.0,
) -> tuple[bytes, Optional[np.ndarray], int, float]:
    """
    Run RVC conversion on fixed-size padded [left_context + new_hop + right_lookahead],
    trim right lookahead edge at native RVC sample rate (32k/40k/48kHz), run vectorized GPU SOLA
    emitting an exact fixed hop length, downsample to 8kHz, apply telephony bandpass + soft limiter,
    and encode G.711 mu-law.
    """
    t0 = time.perf_counter()
    padded_window = _pad_to_fixed_window(window_pcm16, FIXED_WINDOW_SAMPLES)

    with cached.lock:
        engine = cached.engine
        if engine is None:
            raise RuntimeError(f"RVC model {cached.model_name} was unloaded.")

        in_mem = None
        try:
            in_mem = _try_in_memory_infer(
                engine,
                padded_window,
                f0_up_key,
                f0_method,
                index_rate,
                protect,
                rms_mix_rate,
            )
        except Exception as mem_exc:
            logger.debug("In-memory RVC path fallback: %s", mem_exc)
            in_mem = None

        if in_mem is not None:
            out_float, out_sr = in_mem
        else:
            effective_method = f0_method
            try:
                _apply_engine_params(engine, effective_method, f0_up_key, index_rate, protect, rms_mix_rate, formant_shift)
            except Exception:
                effective_method = "rmvpe"
                _apply_engine_params(engine, effective_method, f0_up_key, index_rate, protect, rms_mix_rate, formant_shift)

            shm_dir = "/dev/shm" if Path("/dev/shm").is_dir() else None
            with tempfile.NamedTemporaryFile(suffix=".wav", dir=shm_dir, delete=True) as tmp_in, tempfile.NamedTemporaryFile(
                suffix=".wav", dir=shm_dir, delete=True
            ) as tmp_out:
                with wave.open(tmp_in.name, "wb") as wf:
                    wf.setnchannels(1)
                    wf.setsampwidth(2)
                    wf.setframerate(INPUT_SR)
                    wf.writeframes(padded_window.tobytes())

                try:
                    engine.infer_file(tmp_in.name, tmp_out.name)
                except Exception as exc:
                    if effective_method in ("rmvpe_onnx", "fcpe"):
                        logger.warning("[rvc] infer_file fallback from %s to rmvpe: %s", effective_method, exc)
                        _apply_engine_params(engine, "rmvpe", f0_up_key, index_rate, protect, rms_mix_rate, formant_shift)
                        engine.infer_file(tmp_in.name, tmp_out.name)
                    else:
                        raise

                with wave.open(tmp_out.name, "rb") as wf_out:
                    out_sr = wf_out.getframerate()
                    out_frames = wf_out.readframes(wf_out.getnframes())

            out_pcm = np.frombuffer(out_frames, dtype=np.int16).astype(np.float32)
            if out_pcm.size == 0:
                raise RuntimeError("RVC returned no audio.")
            out_float = out_pcm / 32768.0

    if out_float.size == 0:
        raise RuntimeError("RVC returned empty audio.")

    # Reset SOLA buffer if model target SR changed across voice switches
    if sola_buf_native is not None and sola_sr != out_sr:
        sola_buf_native = None

    sola_len = max(16, int(round(out_sr * RVC_SOLA_MS / 1000.0)))
    search_len = max(8, int(round(out_sr * RVC_SOLA_SEARCH_MS / 1000.0)))
    right_trim_native = int(round(right_trim_samples_16k * out_sr / INPUT_SR))
    hop_native = max(1, int(round(keep_tail_samples_16k * out_sr / INPUT_SR)))

    if right_trim_native > 0 and out_float.size > right_trim_native + sola_len:
        out_float = out_float[:-right_trim_native]

    # Slice enough tail for exact hop_native + sola_len + search_len
    want = hop_native + sola_len + (search_len if sola_buf_native is not None else 0)
    if out_float.size >= want:
        segment = out_float[-want:]
    else:
        segment = np.pad(out_float, (want - out_float.size, 0), mode="constant")

    emitted_native, next_sola = sola_stitch_native(
        segment,
        hop_native,
        sola_buf_native,
        sola_len,
        search_len,
        device=RVC_DEVICE,
    )

    emitted_8k = resample_audio(emitted_native, out_sr, 8000)
    emitted_8k = apply_telephony_postprocess_8k(emitted_8k)
    mulaw = to_mulaw(emitted_8k)
    delay_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    return mulaw, next_sola, out_sr, delay_ms


async def convert(*args: Any) -> tuple[bytes, Optional[np.ndarray], int, float]:
    async with _infer_semaphore:
        return await asyncio.to_thread(convert_window_sync, *args)


def encode_output_frame(mulaw: bytes, delay_ms: float, binary_mode: bool) -> tuple[bool, Any]:
    if binary_mode:
        return True, b"SVC2" + struct.pack("<f", float(delay_ms)) + mulaw
    return False, json.dumps(
        {"type": "audio_mulaw", "mulawBase64": base64.b64encode(mulaw).decode("ascii"), "delayMs": delay_ms}
    )


@app.get("/health")
async def health():
    pth, _ = resolve_model_paths("default")
    with _pool_lock:
        loaded_names = [entry.model_name for entry in _model_pool.values()]
    return {
        "ok": len(loaded_names) > 0 or bool(pth),
        "cuda": torch.cuda.is_available(),
        "device": RVC_DEVICE,
        "engine": "rvc",
        "modelReady": bool(pth),
        "modelName": loaded_names[-1] if loaded_names else (Path(pth).name if pth else None),
        "loadedModels": loaded_names,
        "maxLoadedModels": RVC_MAX_LOADED_MODELS,
        "blockMs": int(BLOCK_SAMPLES * 1000 / INPUT_SR),
        "contextMs": int(CONTEXT_SAMPLES * 1000 / INPUT_SR),
        "rightLookaheadMs": int(EXTRA_RIGHT_SAMPLES * 1000 / INPUT_SR),
        "solaMs": RVC_SOLA_MS,
        "solaSearchMs": RVC_SOLA_SEARCH_MS,
        "vadEnabled": RVC_VAD_ENABLED,
        "sileroVad": get_silero_vad_model() is not None,
        "silenceThresholdDb": RVC_SILENCE_DB,
        "rmsMixRate": RVC_RMS_MIX_RATE,
        "maxConcurrency": RVC_MAX_CONCURRENCY,
    }


@app.websocket("/ws/rvc")
async def rvc_websocket(ws: WebSocket):
    auth = ws.headers.get("authorization", "")
    if not verify_bearer_token(auth):
        await ws.close(code=1008, reason="Unauthorized")
        return

    await ws.accept()
    voice_id = "default"
    cached_model: Optional[CachedRvcModel] = None
    model_name = "unloaded"
    binary_audio = False

    session_pitch = RVC_F0_UP_KEY
    session_f0_method = RVC_F0_METHOD
    session_index_rate = RVC_INDEX_RATE
    session_protect = RVC_PROTECT
    session_rms_mix_rate = RVC_RMS_MIX_RATE
    session_formant_shift = 0.0
    session_vad_enabled = RVC_VAD_ENABLED
    session_silence_db = RVC_SILENCE_DB

    context_buf = np.zeros(0, dtype=np.int16)
    pending_new = np.zeros(0, dtype=np.int16)
    sola_buf_native: Optional[np.ndarray] = None
    sola_sr = 0
    hpf_zi: Optional[np.ndarray] = None
    vad_hangover_remaining = 0
    odd_byte = b""

    async def send_audio(mulaw: bytes, delay_ms: float):
        if not mulaw:
            return
        is_bin, payload = encode_output_frame(mulaw, delay_ms, binary_audio)
        if is_bin:
            await ws.send_bytes(payload)
        else:
            await ws.send_text(payload)

    try:
        while True:
            message = await ws.receive()
            if message["type"] == "websocket.disconnect":
                break

            if message.get("text") is not None:
                try:
                    ctrl = json.loads(message["text"])
                except json.JSONDecodeError:
                    continue
                if not isinstance(ctrl, dict):
                    continue

                msg_type = ctrl.get("type")
                if msg_type == "ping":
                    await ws.send_text(json.dumps({"type": "pong", "model": model_name}))
                    continue

                if msg_type == "config":
                    voice_id = str(ctrl.get("voiceId") or "default")
                    binary_audio = bool(ctrl.get("binaryAudio", False))
                    if isinstance(ctrl.get("pitchShift"), (int, float)):
                        session_pitch = max(-12, min(12, int(ctrl["pitchShift"])))
                    if isinstance(ctrl.get("f0UpKey"), (int, float)):
                        session_pitch = max(-12, min(12, int(ctrl["f0UpKey"])))
                    if isinstance(ctrl.get("f0Method"), str) and ctrl["f0Method"] in ALLOWED_F0_METHODS:
                        session_f0_method = ctrl["f0Method"]
                    if isinstance(ctrl.get("indexRate"), (int, float)):
                        session_index_rate = max(0.0, min(1.0, float(ctrl["indexRate"])))
                    if isinstance(ctrl.get("protect"), (int, float)):
                        session_protect = max(0.0, min(0.5, float(ctrl["protect"])))
                    if isinstance(ctrl.get("rmsMixRate"), (int, float)):
                        session_rms_mix_rate = max(0.0, min(1.0, float(ctrl["rmsMixRate"])))
                    if isinstance(ctrl.get("formantShift"), (int, float)):
                        session_formant_shift = max(-2.0, min(2.0, float(ctrl["formantShift"])))
                    if isinstance(ctrl.get("vadEnabled"), bool):
                        session_vad_enabled = ctrl["vadEnabled"]
                    if isinstance(ctrl.get("silenceThresholdDb"), (int, float)):
                        session_silence_db = max(-80.0, min(-15.0, float(ctrl["silenceThresholdDb"])))

                    cached_model = None
                    sola_buf_native = None
                    sola_sr = 0
                    hpf_zi = None
                    vad_hangover_remaining = 0

                    try:
                        async with _model_load_lock:
                            cached_model = await asyncio.to_thread(
                                get_or_load_rvc,
                                voice_id,
                                session_f0_method,
                                session_pitch,
                                session_index_rate,
                                session_protect,
                                session_rms_mix_rate,
                            )
                        model_name = cached_model.model_name
                        async with _infer_semaphore:
                            warm_win = np.zeros(FIXED_WINDOW_SAMPLES, dtype=np.int16)
                            await asyncio.to_thread(
                                convert_window_sync,
                                cached_model,
                                warm_win,
                                BLOCK_SAMPLES,
                                EXTRA_RIGHT_SAMPLES,
                                None,
                                0,
                                session_pitch,
                                session_f0_method,
                                session_index_rate,
                                session_protect,
                                session_rms_mix_rate,
                                session_formant_shift,
                            )
                        await ws.send_text(
                            json.dumps(
                                {
                                    "type": "ready",
                                    "model": model_name,
                                    "voiceId": voice_id,
                                    "sampleRate": 8000,
                                    "format": "mulaw_8000",
                                    "binaryAudio": binary_audio,
                                    "vadEnabled": session_vad_enabled,
                                    "rmsMixRate": session_rms_mix_rate,
                                }
                            )
                        )
                    except Exception as exc:
                        await ws.send_text(json.dumps({"type": "error", "message": str(exc)}))
                    continue

                if msg_type == "barge_in":
                    context_buf = np.zeros(0, dtype=np.int16)
                    pending_new = np.zeros(0, dtype=np.int16)
                    sola_buf_native = None
                    sola_sr = 0
                    hpf_zi = None
                    vad_hangover_remaining = 0
                    continue

                if msg_type in ("flush", "soft_flush"):
                    is_hard_flush = msg_type == "flush"
                    try:
                        if pending_new.size >= 320 and cached_model is not None:
                            has_speech = (not session_vad_enabled) or vad_hangover_remaining > 0 or is_hop_active_speech(
                                pending_new, session_silence_db
                            )
                            if has_speech:
                                window = np.concatenate([context_buf, pending_new])
                                mulaw, sola_buf_native, sola_sr, delay_ms = await convert(
                                    cached_model,
                                    window,
                                    int(pending_new.size),
                                    0,
                                    sola_buf_native,
                                    sola_sr,
                                    session_pitch,
                                    session_f0_method,
                                    session_index_rate,
                                    session_protect,
                                    session_rms_mix_rate,
                                    session_formant_shift,
                                )
                                await send_audio(mulaw, delay_ms)
                        if sola_buf_native is not None and sola_sr > 0:
                            tail_8k = drain_sola_tail_to_8k(sola_buf_native, sola_sr)
                            tail_8k = apply_telephony_postprocess_8k(tail_8k)
                            await send_audio(to_mulaw(tail_8k), 0.0)
                            sola_buf_native = None
                    except Exception as exc:
                        logger.exception("[rvc] %s error", msg_type)
                        await ws.send_text(json.dumps({"type": "error", "message": str(exc)}))
                    if is_hard_flush:
                        context_buf = np.zeros(0, dtype=np.int16)
                        pending_new = np.zeros(0, dtype=np.int16)
                        hpf_zi = None
                        vad_hangover_remaining = 0
                    else:
                        if pending_new.size > 0:
                            context_buf = np.concatenate([context_buf, pending_new])[-CONTEXT_SAMPLES:]
                            pending_new = np.zeros(0, dtype=np.int16)
                    await ws.send_text(json.dumps({"type": "flushed" if is_hard_flush else "soft_flushed"}))
                    continue

            elif message.get("bytes") is not None:
                raw_bytes = message["bytes"]
                if not raw_bytes:
                    continue
                if cached_model is None:
                    try:
                        async with _model_load_lock:
                            cached_model = await asyncio.to_thread(
                                get_or_load_rvc,
                                voice_id,
                                session_f0_method,
                                session_pitch,
                                session_index_rate,
                                session_protect,
                                session_rms_mix_rate,
                            )
                        model_name = cached_model.model_name
                    except Exception as exc:
                        await ws.send_text(json.dumps({"type": "error", "message": str(exc)}))
                        continue

                raw_bytes = odd_byte + raw_bytes
                usable = len(raw_bytes) - len(raw_bytes) % 2
                odd_byte = raw_bytes[usable:]
                incoming_pcm = np.frombuffer(raw_bytes[:usable], dtype=np.int16)
                incoming_pcm, hpf_zi = apply_input_hpf_16k(incoming_pcm, hpf_zi)
                pending_new = np.concatenate([pending_new, incoming_pcm])

                # Queue-depth backpressure: shed stale audio if lagging > 300ms behind real time
                max_buffered = BLOCK_SAMPLES * RVC_MAX_PENDING_HOPS + EXTRA_RIGHT_SAMPLES
                if pending_new.size > max_buffered:
                    shed = pending_new.size - (BLOCK_SAMPLES + EXTRA_RIGHT_SAMPLES)
                    if shed > 0:
                        logger.warning("[rvc] Shedding %d stale samples to preserve real-time latency", shed)
                        context_buf = np.concatenate([context_buf, pending_new[:shed]])[-CONTEXT_SAMPLES:]
                        pending_new = pending_new[shed:]

                while pending_new.size >= BLOCK_SAMPLES + EXTRA_RIGHT_SAMPLES:
                    hop = pending_new[:BLOCK_SAMPLES]
                    lookahead = pending_new[BLOCK_SAMPLES : BLOCK_SAMPLES + EXTRA_RIGHT_SAMPLES]
                    pending_new = pending_new[BLOCK_SAMPLES:]

                    # Server-side VAD + RMS silence gate with hangover tail
                    if session_vad_enabled:
                        if is_hop_active_speech(hop, session_silence_db):
                            vad_hangover_remaining = RVC_VAD_HANGOVER_HOPS
                        elif vad_hangover_remaining > 0:
                            vad_hangover_remaining -= 1
                        else:
                            hop_8k_len = BLOCK_SAMPLES // 2
                            comfort = generate_comfort_noise_8k(hop_8k_len)
                            if sola_buf_native is not None and sola_sr > 0:
                                tail_8k = drain_sola_tail_to_8k(sola_buf_native, sola_sr)
                                sola_buf_native = None
                                n_copy = min(tail_8k.size, comfort.size)
                                comfort[:n_copy] += tail_8k[:n_copy]
                            await send_audio(to_mulaw(comfort), 0.0)
                            context_buf = np.concatenate([context_buf, hop])[-CONTEXT_SAMPLES:]
                            continue

                    window = np.concatenate([context_buf, hop, lookahead])

                    try:
                        mulaw, sola_buf_native, sola_sr, delay_ms = await convert(
                            cached_model,
                            window,
                            BLOCK_SAMPLES,
                            EXTRA_RIGHT_SAMPLES,
                            sola_buf_native,
                            sola_sr,
                            session_pitch,
                            session_f0_method,
                            session_index_rate,
                            session_protect,
                            session_rms_mix_rate,
                            session_formant_shift,
                        )
                        hop_ms = BLOCK_SAMPLES * 1000 / INPUT_SR
                        log = logger.warning if delay_ms > hop_ms else logger.info
                        log("[rvc] voiceId=%s delayMs=%.1f budgetMs=%.0f", voice_id, delay_ms, hop_ms)
                        await send_audio(mulaw, delay_ms)
                    except WebSocketDisconnect:
                        raise
                    except Exception as exc:
                        logger.exception("[rvc] chunk error")
                        sola_buf_native = None
                        await ws.send_text(json.dumps({"type": "error", "message": str(exc)}))

                    context_buf = np.concatenate([context_buf, hop])[-CONTEXT_SAMPLES:]

    except WebSocketDisconnect:
        pass


if __name__ == "__main__":
    if not RVC_API_KEY:
        sys.exit("Set RVC_API_KEY before starting the worker.")
    if not RVC_LAZY_LOAD:
        try:
            get_or_load_rvc("default")  # fail at startup, not on the first call
        except Exception:
            logger.exception("RVC failed to load")
            sys.exit(1)
    port = int(os.getenv("PORT", "8010"))
    uvicorn.run(app, host="0.0.0.0", port=port, ws_ping_interval=15, ws_ping_timeout=15)
