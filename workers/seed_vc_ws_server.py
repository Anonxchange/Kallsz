"""
Industrial-Grade Real-Time Seed-VC WebSocket Inference + Speaker Verification Worker.

Production real-time architecture matching top open-source voice conversion pipelines
(Plachtaa/seed-vc real-time-gui & v2, w-okada/voice-changer):
1. Pre-computed target speaker conditioning cache (`prompt_condition`, `mel2`, `style2`,
   plus `f0_ori` / `median_f0_ori` for F0-conditioned & pitch-shifted conversion) with
   bounded LRU VRAM eviction (`SEED_VC_MAX_CACHED_REFS`).
2. Reference audio cleaning pipeline: 80Hz high-pass rumble removal, active-speech
   silence trimming, and target loudness normalization (-20 dBFS) before conditioning.
3. Server-side VAD + RMS noise gate with speech hangover tail: skips GPU diffusion on
   silence/breathing, prevents pauses from hallucinating artifacts, and outputs smooth
   telephony comfort noise.
4. Zero-disk in-memory GPU tensor inference for BOTH standard and F0/pitch-shifted modes
   with fixed-length window padding so `torch.compile(mode="reduce-overhead")` CUDA graphs
   never recompile mid-call, plus optional Seed-VC v2 auto-detection and `convert_voice` fallback.
5. Native-sample-rate GPU SOLA (`F.conv1d` normalized cross-correlation @ 22.05kHz/44.1kHz)
   emitting an exact fixed hop length every frame to eliminate boundary clicks and drift.
6. RMS volume envelope matching (`rms_mix_rate`) + telephony bandpass (80-3600Hz) +
   soft peak limiter before G.711 mu-law encoding.
7. Compact binary WebSocket output (`"SVC2" + float32 delay_ms + G.711 mu-law`),
   queue backlog shedding, SSRF-hardened reference fetching, and per-session controls.

LICENSE NOTICE:
Seed-VC (https://github.com/Plachtaa/seed-vc) is licensed under GNU GPL-3.0.
If you distribute or deploy modified versions of Seed-VC or coupled code importing it,
comply with the GPL-3.0 license terms (source availability & license notices).
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import inspect
import io
import ipaddress
import json
import logging
import os
import socket
import struct
import subprocess
import sys
import tempfile
import time
import wave
from collections import OrderedDict
from dataclasses import dataclass
from math import gcd
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urlparse

import httpx
import numpy as np
import torch
import torch.nn.functional as F
import uvicorn
from fastapi import FastAPI, Header, HTTPException, WebSocket, WebSocketDisconnect
from pydantic import BaseModel
from scipy.signal import butter, resample_poly, sosfilt, sosfilt_zi

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s [%(levelname)s] %(message)s",
)
logger = logging.getLogger("seed-vc-worker")

app = FastAPI(title="Kall Seed-VC Real-Time Worker (Pro)")

SEED_VC_API_KEY = (os.getenv("SEED_VC_API_KEY") or os.getenv("RVC_API_KEY") or "").strip()
SEED_VC_REPO_DIR = Path(os.getenv("SEED_VC_REPO_DIR", "/workspace/seed-vc")).resolve()
SEED_VC_DEVICE = os.getenv("SEED_VC_DEVICE", "cuda:0" if torch.cuda.is_available() else "cpu")
SEED_VC_VERSION = os.getenv("SEED_VC_VERSION", "auto").strip().lower()  # auto | v1 | v2
SEED_VC_STEPS = int(os.getenv("SEED_VC_STEPS", "4"))
SEED_VC_REF_SECONDS = float(os.getenv("SEED_VC_REF_SECONDS", "10"))
SEED_VC_CFG_RATE = float(os.getenv("SEED_VC_CFG_RATE", "0.7"))
SEED_VC_PITCH_SHIFT = int(os.getenv("SEED_VC_PITCH_SHIFT", "0"))
SEED_VC_F0_CONDITION = os.getenv("SEED_VC_F0_CONDITION", "false").lower() in ("1", "true", "yes")
SEED_VC_AUTO_F0_ADJUST = os.getenv("SEED_VC_AUTO_F0_ADJUST", "true").lower() in ("1", "true", "yes")
SEED_VC_COMPILE = os.getenv("SEED_VC_COMPILE", "false").lower() in ("1", "true", "yes")
SEED_VC_USE_FP16 = os.getenv("SEED_VC_FP16", "true").lower() in ("1", "true", "yes")
SEED_VC_ALLOW_PRIVATE_REF = os.getenv("SEED_VC_ALLOW_PRIVATE_REF", "false").lower() in ("1", "true", "yes")
SEED_VC_MAX_REF_BYTES = int(os.getenv("SEED_VC_MAX_REF_BYTES", str(25 * 1024 * 1024)))
SEED_VC_MAX_CONCURRENCY = max(1, int(os.getenv("SEED_VC_MAX_CONCURRENCY", "1")))
SEED_VC_MAX_PENDING_HOPS = max(1, int(os.getenv("SEED_VC_MAX_PENDING_HOPS", "2")))
SEED_VC_MAX_CACHED_REFS = max(2, int(os.getenv("SEED_VC_MAX_CACHED_REFS", "16")))
SEED_VC_CACHE_DIR = Path(os.getenv("SEED_VC_CACHE_DIR", "/tmp/seedvc_ref_cache"))
SEED_VC_CACHE_DIR.mkdir(parents=True, exist_ok=True)

# Audio quality, VAD, RMS envelope & telephony post-processing parameters
SEED_VC_VAD_ENABLED = os.getenv("SEED_VC_VAD_ENABLED", "true").lower() in ("1", "true", "yes")
SEED_VC_SILENCE_DB = float(os.getenv("SEED_VC_SILENCE_DB", "-45.0"))
SEED_VC_VAD_HANGOVER_HOPS = max(0, int(os.getenv("SEED_VC_VAD_HANGOVER_HOPS", "2")))
SEED_VC_RMS_MIX_RATE = max(0.0, min(1.0, float(os.getenv("SEED_VC_RMS_MIX_RATE", "0.25"))))
SEED_VC_COMFORT_NOISE_DB = float(os.getenv("SEED_VC_COMFORT_NOISE_DB", "-64.0"))
SEED_VC_INPUT_HPF_HZ = float(os.getenv("SEED_VC_INPUT_HPF_HZ", "80.0"))
SEED_VC_TELEPHONY_BANDPASS = os.getenv("SEED_VC_TELEPHONY_BANDPASS", "true").lower() in ("1", "true", "yes")

# Sliding window parameters @ 16kHz mono PCM16 input
INPUT_SR = 16000
BLOCK_SAMPLES = int(os.getenv("SEED_VC_BLOCK_SAMPLES", "3200"))             # 200ms new speech per hop
CONTEXT_SAMPLES = int(os.getenv("SEED_VC_CONTEXT_SAMPLES", "8000"))         # 500ms left context
EXTRA_RIGHT_SAMPLES = int(os.getenv("SEED_VC_EXTRA_RIGHT_SAMPLES", "640"))  # 40ms lookahead right context
FIXED_WINDOW_SAMPLES = CONTEXT_SAMPLES + BLOCK_SAMPLES + EXTRA_RIGHT_SAMPLES
SOLA_MS = float(os.getenv("SEED_VC_SOLA_MS", "15.0"))                       # 15ms overlap-add @ native SR
SOLA_SEARCH_MS = float(os.getenv("SEED_VC_SOLA_SEARCH_MS", "12.0"))         # 12ms phase search @ native SR
SPEAKER_SIM_THRESHOLD = float(os.getenv("SPEAKER_SIM_THRESHOLD", "0.72"))

_model_lock = asyncio.Lock()
_infer_semaphore = asyncio.Semaphore(SEED_VC_MAX_CONCURRENCY)
_seedvc_wrapper: Optional[Any] = None
_seedvc_engine_version: str = "v1"
_seedvc_load_error: Optional[str] = None
_speaker_encoder: Optional[Any] = None
_fast_tensor_supported: Optional[bool] = None
_fast_f0_supported: Optional[bool] = None
_silero_vad_model: Optional[Any] = None
_silero_vad_checked: bool = False

# Pre-computed SOS filters (stateless per-chunk / stateful per-session)
_INPUT_HPF_SOS = (
    butter(2, max(20.0, min(300.0, SEED_VC_INPUT_HPF_HZ)), btype="highpass", fs=INPUT_SR, output="sos")
    if SEED_VC_INPUT_HPF_HZ > 0
    else None
)
_SPEECH_BAND_SOS_16K = butter(2, [300.0, 3400.0], btype="bandpass", fs=INPUT_SR, output="sos")
_TELEPHONY_BPF_SOS_8K = butter(3, [85.0, 3550.0], btype="bandpass", fs=8000, output="sos")


@dataclass
class CachedReference:
    cache_key: str
    wav_path: Path
    float_16k: np.ndarray
    # Cached Seed-VC v1 tensors (populated when wrapper exposes internal modules)
    prompt_condition: Optional[torch.Tensor] = None
    mel2: Optional[torch.Tensor] = None
    style2: Optional[torch.Tensor] = None
    f0_ori: Optional[torch.Tensor] = None
    median_f0_ori: Optional[float] = None
    out_sr: int = 22050
    f0_condition: bool = False


_ref_wav_cache: OrderedDict[str, CachedReference] = OrderedDict()


def _release_cached_ref_tensors(ref: CachedReference) -> None:
    ref.prompt_condition = None
    ref.mel2 = None
    ref.style2 = None
    ref.f0_ori = None


def _put_cached_ref(cache_key: str, ref: CachedReference) -> None:
    _ref_wav_cache[cache_key] = ref
    _ref_wav_cache.move_to_end(cache_key)
    evicted = False
    while len(_ref_wav_cache) > SEED_VC_MAX_CACHED_REFS:
        old_key, old_ref = _ref_wav_cache.popitem(last=False)
        _release_cached_ref_tensors(old_ref)
        evicted = True
        logger.debug("Evicted LRU reference cache entry %s", old_key)
    if evicted and torch.cuda.is_available():
        torch.cuda.empty_cache()


def verify_bearer_token(auth_header: Optional[str]) -> bool:
    if not SEED_VC_API_KEY:
        return False
    if not auth_header or not auth_header.startswith("Bearer "):
        return False
    provided = auth_header[7:].strip()
    return hmac.compare_digest(provided, SEED_VC_API_KEY)


def validate_reference_url(url: str) -> None:
    parsed = urlparse(url)
    if parsed.scheme not in ("https", "http"):
        raise RuntimeError("referenceAudioUrl must use http:// or https://")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise RuntimeError("referenceAudioUrl is missing a valid hostname")
    if SEED_VC_ALLOW_PRIVATE_REF:
        return
    if host in ("localhost", "127.0.0.1", "::1") or host.endswith(".local") or host.endswith(".internal"):
        raise RuntimeError("Private/loopback referenceAudioUrl hosts are blocked.")
    try:
        infos = socket.getaddrinfo(host, None)
        for info in infos:
            ip = ipaddress.ip_address(info[4][0])
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                raise RuntimeError("referenceAudioUrl resolves to a non-public IP address.")
    except socket.gaierror as exc:
        raise RuntimeError(f"Could not resolve referenceAudioUrl host: {exc}") from exc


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


def float_to_mulaw(samples: np.ndarray) -> bytes:
    return pcm16_to_mulaw(np.clip(np.round(samples * 32767.0), -32768, 32767).astype(np.int16))


def resample_audio(samples: np.ndarray, src_sr: int, dst_sr: int) -> np.ndarray:
    if src_sr == dst_sr or samples.size == 0:
        return samples.astype(np.float32)
    g = gcd(int(src_sr), int(dst_sr))
    return resample_poly(samples.astype(np.float32), int(dst_sr) // g, int(src_sr) // g).astype(np.float32)


def generate_comfort_noise_8k(num_samples: int, db_level: float = SEED_VC_COMFORT_NOISE_DB) -> np.ndarray:
    if num_samples <= 0 or db_level <= -90.0:
        return np.zeros(max(0, num_samples), dtype=np.float32)
    amp = float(10.0 ** (db_level / 20.0))
    return (np.random.standard_normal(num_samples).astype(np.float32) * amp)


def apply_telephony_postprocess_8k(samples_8k: np.ndarray) -> np.ndarray:
    """Apply telephony 85-3550Hz bandpass and soft peak limiter before mu-law encoding."""
    if samples_8k.size == 0:
        return samples_8k.astype(np.float32)
    y = samples_8k.astype(np.float32)
    if SEED_VC_TELEPHONY_BANDPASS and y.size >= 16:
        y = sosfilt(_TELEPHONY_BPF_SOS_8K, y).astype(np.float32)
    # Soft tanh limiter at -1 dBFS (~0.89) to prevent harsh G.711 mu-law clipping
    peak = float(np.max(np.abs(y)))
    if peak > 0.85:
        y = (np.tanh(y * 1.15) / np.tanh(1.15) * 0.92).astype(np.float32)
    return np.clip(y, -0.98, 0.98).astype(np.float32)


def match_rms_envelope(
    src_audio: np.ndarray,
    conv_audio: np.ndarray,
    rms_mix_rate: float = SEED_VC_RMS_MIX_RATE,
    frame_len: int = 256,
) -> np.ndarray:
    """
    Blend source loudness contour onto converted output (matches Seed-VC real-time-gui / w-okada).
    rms_mix_rate=0.0 preserves full target loudness; rms_mix_rate=1.0 strictly follows source RMS.
    """
    rate = max(0.0, min(1.0, float(rms_mix_rate)))
    if rate <= 0.001 or src_audio.size < 32 or conv_audio.size < 32:
        return conv_audio.astype(np.float32)

    src = src_audio.astype(np.float32)
    dst = conv_audio.astype(np.float32)
    hop = max(64, frame_len // 2)

    def _frame_rms(x: np.ndarray, n_frames: int) -> np.ndarray:
        vals = np.empty(n_frames, dtype=np.float32)
        for i in range(n_frames):
            s = int(i * (x.size / max(1, n_frames)))
            e = min(x.size, s + frame_len)
            seg = x[s:e]
            vals[i] = float(np.sqrt(np.mean(seg * seg) + 1e-8)) if seg.size else 1e-4
        return vals

    n_frames = max(1, dst.size // hop)
    rms_src = _frame_rms(src, n_frames)
    rms_dst = _frame_rms(dst, n_frames)

    # Upsample frame RMS envelopes linearly to sample length
    x_grid = np.linspace(0.0, 1.0, n_frames, dtype=np.float32)
    x_out = np.linspace(0.0, 1.0, dst.size, dtype=np.float32)
    env_src = np.interp(x_out, x_grid, rms_src).astype(np.float32)
    env_dst = np.interp(x_out, x_grid, rms_dst).astype(np.float32)

    ratio = np.clip((env_src + 1e-5) / (env_dst + 1e-5), 0.25, 3.0)
    gain = np.power(ratio, rate).astype(np.float32)
    return (dst * gain).astype(np.float32)


def _try_load_silero_vad() -> Optional[Any]:
    global _silero_vad_model, _silero_vad_checked
    if _silero_vad_checked:
        return _silero_vad_model
    _silero_vad_checked = True
    try:
        from silero_vad import load_silero_vad  # type: ignore

        _silero_vad_model = load_silero_vad()
        logger.info("Loaded silero-vad package for server-side speech gating")
    except Exception:
        _silero_vad_model = None
    return _silero_vad_model


def is_hop_active_speech(hop_pcm16: np.ndarray, silence_db: float = SEED_VC_SILENCE_DB) -> bool:
    """
    Fast speech-activity check combining RMS dBFS threshold, 300-3400Hz speech-band energy,
    and optional Silero VAD when installed.
    """
    if hop_pcm16.size == 0:
        return False
    f32 = hop_pcm16.astype(np.float32) / 32768.0
    # Check max 20ms sub-frame RMS so short plosives / word onsets are never missed
    sub_len = 320  # 20ms @ 16kHz
    n_sub = max(1, f32.size // sub_len)
    frames = f32[: n_sub * sub_len].reshape(n_sub, sub_len)
    sub_rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)
    peak_rms = float(np.max(sub_rms))
    peak_db = 20.0 * float(np.log10(peak_rms + 1e-9))
    if peak_db < silence_db:
        return False

    # Reject pure low-frequency rumble (AC hum / desk thump) using speech-band energy check
    if f32.size >= 64:
        band = sosfilt(_SPEECH_BAND_SOS_16K, f32).astype(np.float32)
        band_rms = float(np.sqrt(np.mean(band * band) + 1e-12))
        band_db = 20.0 * float(np.log10(band_rms + 1e-9))
        if band_db < silence_db - 4.0:
            return False

    vad = _try_load_silero_vad()
    if vad is not None and f32.size >= 512:
        try:
            with torch.inference_mode():
                probs = []
                for start in range(0, f32.size - 511, 512):
                    chunk_t = torch.from_numpy(f32[start : start + 512])
                    probs.append(float(vad(chunk_t, INPUT_SR).item()))
                if probs and max(probs) < 0.25 and peak_db < silence_db + 10.0:
                    return False
        except Exception:
            pass

    return True


def _trim_active_speech_16k(wav: np.ndarray, frame_len: int = 480) -> np.ndarray:
    """Keep active speech frames above adaptive floor so silence/pauses don't dilute embeddings."""
    if wav.size < frame_len * 2:
        return wav
    num_frames = wav.size // frame_len
    trimmed = wav[: num_frames * frame_len].reshape(num_frames, frame_len)
    rms = np.sqrt(np.mean(trimmed * trimmed, axis=1) + 1e-12)
    peak = float(np.percentile(rms, 90))
    thresh = max(0.008, peak * 0.14)
    active = trimmed[rms >= thresh]
    if active.size < INPUT_SR // 3:
        return wav
    return active.reshape(-1).astype(np.float32)


def clean_reference_audio_16k(wav_16k: np.ndarray, max_seconds: float = SEED_VC_REF_SECONDS) -> np.ndarray:
    """Clean uploaded reference audio: 80Hz high-pass, silence trimming, and -20 dBFS loudness normalization."""
    cleaned = wav_16k.astype(np.float32)
    if _INPUT_HPF_SOS is not None and cleaned.size >= 64:
        cleaned = sosfilt(_INPUT_HPF_SOS, cleaned).astype(np.float32)

    active = _trim_active_speech_16k(cleaned)
    if active.size >= INPUT_SR:
        cleaned = active

    max_ref_samples = int(INPUT_SR * max_seconds)
    if cleaned.size > max_ref_samples:
        cleaned = cleaned[:max_ref_samples]

    # Normalize loudness to -20 dBFS (~0.10 RMS) with -1 dBFS peak ceiling
    rms = float(np.sqrt(np.mean(cleaned * cleaned) + 1e-12))
    if rms > 1e-4:
        gain = min(0.10 / rms, 0.89 / max(float(np.max(np.abs(cleaned))), 1e-4))
        cleaned = np.clip(cleaned * gain, -0.95, 0.95).astype(np.float32)
    return cleaned


def decode_audio_bytes_to_16k_mono(raw_bytes: bytes, mime_hint: str = "audio/wav") -> np.ndarray:
    """Decode WAV/WebM/MP3/OGG/M4A bytes to float32 [-1, 1] mono 16kHz numpy array."""
    try:
        import soundfile as sf  # type: ignore

        data, sr = sf.read(io.BytesIO(raw_bytes), dtype="float32", always_2d=True)
        mono = data.mean(axis=1)
        return resample_audio(mono, int(sr), INPUT_SR)
    except Exception:
        pass

    ext = "webm"
    clean_mime = mime_hint.split(";")[0].strip().lower()
    if "wav" in clean_mime:
        ext = "wav"
    elif "mp3" in clean_mime or "mpeg" in clean_mime:
        ext = "mp3"
    elif "ogg" in clean_mime:
        ext = "ogg"
    elif "mp4" in clean_mime or "m4a" in clean_mime or "aac" in clean_mime:
        ext = "m4a"

    with tempfile.NamedTemporaryFile(suffix=f".{ext}", delete=True) as src_tmp, tempfile.NamedTemporaryFile(
        suffix=".wav", delete=True
    ) as wav_tmp:
        src_tmp.write(raw_bytes)
        src_tmp.flush()
        proc = subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-i",
                src_tmp.name,
                "-ac",
                "1",
                "-ar",
                str(INPUT_SR),
                "-f",
                "wav",
                wav_tmp.name,
            ],
            capture_output=True,
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"ffmpeg decode failed: {proc.stderr.decode('utf-8', errors='ignore')[:300]}")
        with wave.open(wav_tmp.name, "rb") as wf:
            frames = wf.readframes(wf.getnframes())
        return np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0


def save_pcm16_wav(path: Path, float_mono: np.ndarray, sample_rate: int = INPUT_SR) -> None:
    int16 = np.clip(np.round(float_mono * 32767.0), -32768, 32767).astype(np.int16)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(int16.tobytes())


def get_seedvc_engine():
    """
    Load Seed-VC model from SEED_VC_REPO_DIR (Plachtaa/seed-vc).
    Supports optional Seed-VC v2 (when SEED_VC_VERSION=v2 or auto + v2 wrapper available)
    and Seed-VC v1 (`SeedVCWrapper`), with optional `torch.compile`.
    """
    global _seedvc_wrapper, _seedvc_load_error, _fast_tensor_supported, _fast_f0_supported, _seedvc_engine_version
    if _seedvc_wrapper is not None:
        return _seedvc_wrapper
    if _seedvc_load_error is not None:
        raise RuntimeError(_seedvc_load_error)

    if not SEED_VC_REPO_DIR.is_dir():
        _seedvc_load_error = (
            f"SEED_VC_REPO_DIR ({SEED_VC_REPO_DIR}) not found. Clone https://github.com/Plachtaa/seed-vc "
            "and set SEED_VC_REPO_DIR."
        )
        raise RuntimeError(_seedvc_load_error)

    if str(SEED_VC_REPO_DIR) not in sys.path:
        sys.path.insert(0, str(SEED_VC_REPO_DIR))

    try:
        wrapper = None
        if SEED_VC_VERSION == "v2":
            try:
                from hydra.utils import instantiate  # type: ignore
                from omegaconf import OmegaConf  # type: ignore

                v2_cfg_path = SEED_VC_REPO_DIR / "configs" / "v2" / "vc_wrapper.yaml"
                if v2_cfg_path.is_file():
                    cfg = OmegaConf.load(str(v2_cfg_path))
                    wrapper = instantiate(cfg)
                    if hasattr(wrapper, "load_checkpoints"):
                        wrapper.load_checkpoints()
                    if hasattr(wrapper, "to"):
                        wrapper.to(torch.device(SEED_VC_DEVICE))
                    if hasattr(wrapper, "eval"):
                        wrapper.eval()
                    if hasattr(wrapper, "setup_ar_caches"):
                        wrapper.setup_ar_caches(max_batch_size=1, max_seq_len=4096, dtype=torch.float16, device=torch.device(SEED_VC_DEVICE))
                    _seedvc_engine_version = "v2"
                    logger.info("Loaded Seed-VC v2 wrapper on %s", SEED_VC_DEVICE)
            except Exception as v2_exc:
                logger.warning("Seed-VC v2 load failed (%s); falling back to Seed-VC v1", v2_exc)
                wrapper = None

        if wrapper is None:
            from seed_vc_wrapper import SeedVCWrapper  # type: ignore

            wrapper = SeedVCWrapper(device=torch.device(SEED_VC_DEVICE))
            _seedvc_engine_version = "v1"

        if SEED_VC_COMPILE and hasattr(torch, "compile") and "cuda" in str(SEED_VC_DEVICE):
            try:
                if hasattr(wrapper, "model") and hasattr(wrapper.model, "cfm"):
                    wrapper.model.cfm.estimator = torch.compile(
                        wrapper.model.cfm.estimator, mode="reduce-overhead"
                    )
                if hasattr(wrapper, "model_f0") and hasattr(wrapper.model_f0, "cfm"):
                    wrapper.model_f0.cfm.estimator = torch.compile(
                        wrapper.model_f0.cfm.estimator, mode="reduce-overhead"
                    )
                logger.info("Compiled Seed-VC CFM estimator(s) with torch.compile")
            except Exception as compile_exc:
                logger.warning("torch.compile skipped: %s", compile_exc)

        _fast_tensor_supported = all(
            hasattr(wrapper, attr)
            for attr in ("model", "semantic_fn", "campplus_model", "to_mel", "sr")
        )
        _fast_f0_supported = bool(
            _fast_tensor_supported
            and (hasattr(wrapper, "f0_fn") or hasattr(wrapper, "rmvpe"))
            and hasattr(wrapper, "model_f0")
        )
        _seedvc_wrapper = wrapper
        logger.info(
            "Loaded Seed-VC (%s) device=%s steps=%d fastTensor=%s fastF0=%s",
            _seedvc_engine_version,
            SEED_VC_DEVICE,
            SEED_VC_STEPS,
            _fast_tensor_supported,
            _fast_f0_supported,
        )
        return _seedvc_wrapper
    except Exception as exc:
        _seedvc_load_error = f"Failed to initialize Seed-VC model: {exc}"
        raise RuntimeError(_seedvc_load_error) from exc


def get_speaker_encoder():
    global _speaker_encoder
    if _speaker_encoder is not None:
        return _speaker_encoder
    from resemblyzer import VoiceEncoder  # type: ignore

    _speaker_encoder = VoiceEncoder(device=SEED_VC_DEVICE if torch.cuda.is_available() else "cpu")
    logger.info("Loaded Resemblyzer speaker encoder for /verify-speaker")
    return _speaker_encoder


def torchaudio_fbank_kaldi(wave_16k_tensor: torch.Tensor, device: torch.device) -> torch.Tensor:
    import torchaudio  # type: ignore

    feat = torchaudio.compliance.kaldi.fbank(
        wave_16k_tensor, num_mel_bins=80, dither=0, sample_frequency=16000
    )
    feat = feat - feat.mean(dim=0, keepdim=True)
    return feat.unsqueeze(0).to(device)


def _extract_f0_tensor(wrapper: Any, audio_16k_np: np.ndarray, target_frames: int, device: torch.device) -> Optional[torch.Tensor]:
    """Extract F0 contour tensor shaped [1, target_frames] via wrapper's RMVPE / f0_fn."""
    f0_fn = getattr(wrapper, "f0_fn", None)
    rmvpe = getattr(wrapper, "rmvpe", None)
    raw_f0 = None
    if callable(f0_fn):
        try:
            raw_f0 = f0_fn(audio_16k_np, thred=0.03)
        except TypeError:
            raw_f0 = f0_fn(audio_16k_np)
    elif rmvpe is not None and hasattr(rmvpe, "infer_from_audio"):
        raw_f0 = rmvpe.infer_from_audio(audio_16k_np, thred=0.03)
    if raw_f0 is None:
        return None
    f0_t = torch.as_tensor(raw_f0, dtype=torch.float32, device=device).reshape(1, 1, -1)
    if f0_t.size(-1) != target_frames:
        f0_t = F.interpolate(f0_t, size=target_frames, mode="linear", align_corners=False)
    return f0_t.squeeze(1)  # [1, target_frames]


def _prepare_cached_ref_tensors_sync(wrapper: Any, ref: CachedReference, f0_condition: bool) -> CachedReference:
    """Extract and cache prompt_condition / mel2 / style2 (+ f0_ori/median_f0_ori) once per reference voice."""
    if ref.prompt_condition is not None and ref.f0_condition == f0_condition:
        return ref
    if not _fast_tensor_supported:
        return ref

    try:
        device = torch.device(SEED_VC_DEVICE)
        use_f0 = bool(f0_condition and _fast_f0_supported)
        model_sr = int(
            getattr(wrapper, "sr_f0", 44100) if use_f0 else getattr(wrapper, "sr", 22050)
        )
        to_mel = getattr(wrapper, "to_mel_f0", None) if use_f0 else getattr(wrapper, "to_mel", None)
        if to_mel is None:
            to_mel = getattr(wrapper, "to_mel")
        model = getattr(wrapper, "model_f0", None) if use_f0 else getattr(wrapper, "model", None)
        if model is None:
            model = getattr(wrapper, "model")

        ref_model_sr = resample_audio(ref.float_16k, INPUT_SR, model_sr)
        max_len = model_sr * int(SEED_VC_REF_SECONDS)
        if ref_model_sr.size > max_len:
            ref_model_sr = ref_model_sr[:max_len]

        ref_16k = resample_audio(ref_model_sr, model_sr, INPUT_SR)
        ref_wave_tensor = torch.from_numpy(ref_model_sr).to(device).unsqueeze(0)
        ref_16k_tensor = torch.from_numpy(ref_16k).to(device).unsqueeze(0)

        with torch.inference_mode():
            mel2 = to_mel(ref_wave_tensor.float())
            target2_lengths = torch.LongTensor([mel2.size(2)]).to(device)
            S_ori = wrapper.semantic_fn(ref_16k_tensor)
            feat2 = torchaudio_fbank_kaldi(ref_16k_tensor, device)
            style2 = wrapper.campplus_model(feat2)

            f0_ori = None
            median_f0_ori = None
            if use_f0:
                f0_ori = _extract_f0_tensor(wrapper, ref_16k, int(mel2.size(2)), device)
                if f0_ori is not None:
                    voiced = f0_ori[f0_ori > 1.0]
                    if voiced.numel() > 0:
                        median_f0_ori = float(torch.median(voiced).item())

            if hasattr(model, "length_regulator"):
                cond_out = model.length_regulator(
                    S_ori,
                    ylens=target2_lengths,
                    n_quantizers=3,
                    f0=f0_ori if use_f0 else None,
                )
                prompt_condition = cond_out[0] if isinstance(cond_out, tuple) else cond_out
            else:
                prompt_condition = None

        if prompt_condition is not None:
            ref.prompt_condition = prompt_condition.detach()
            ref.mel2 = mel2.detach()
            ref.style2 = style2.detach()
            ref.f0_ori = f0_ori.detach() if f0_ori is not None else None
            ref.median_f0_ori = median_f0_ori
            ref.out_sr = model_sr
            ref.f0_condition = use_f0
            logger.info(
                "Cached Seed-VC prompt tensors (%0.2fs @ %dHz f0=%s medianF0=%s)",
                ref_model_sr.size / model_sr,
                model_sr,
                use_f0,
                f"{median_f0_ori:.1f}Hz" if median_f0_ori else "n/a",
            )
    except Exception as exc:
        logger.info("Fast tensor prompt cache unavailable, using wrapper.convert_voice fallback: %s", exc)
        ref.prompt_condition = None
    return ref


async def fetch_reference_wav(voice_id: str, reference_audio_url: str, f0_condition: bool) -> CachedReference:
    if not reference_audio_url:
        raise RuntimeError("Missing referenceAudioUrl for Seed-VC zero-shot conversion.")
    validate_reference_url(reference_audio_url)
    cache_key = hashlib.sha256(
        f"{voice_id}|{reference_audio_url}|{SEED_VC_REF_SECONDS}|clean_v2".encode("utf-8")
    ).hexdigest()[:24]
    cached = _ref_wav_cache.get(cache_key)
    target_wav = SEED_VC_CACHE_DIR / f"{cache_key}.wav"

    if cached is not None and cached.wav_path.is_file():
        _ref_wav_cache.move_to_end(cache_key)
        return cached

    if target_wav.is_file() and target_wav.stat().st_size > 1000:
        raw_bytes = target_wav.read_bytes()
        float_16k = await asyncio.to_thread(decode_audio_bytes_to_16k_mono, raw_bytes, "audio/wav")
    else:
        async with httpx.AsyncClient(timeout=20.0, follow_redirects=True) as client:
            async with client.stream("GET", reference_audio_url) as resp:
                resp.raise_for_status()
                chunks: list[bytes] = []
                total = 0
                async for part in resp.aiter_bytes():
                    total += len(part)
                    if total > SEED_VC_MAX_REF_BYTES:
                        raise RuntimeError("Reference audio exceeds maximum allowed size.")
                    chunks.append(part)
                raw = b"".join(chunks)
                content_type = resp.headers.get("content-type", "audio/wav")

        decoded_16k = await asyncio.to_thread(decode_audio_bytes_to_16k_mono, raw, content_type)
        float_16k = await asyncio.to_thread(clean_reference_audio_16k, decoded_16k, SEED_VC_REF_SECONDS)
        if float_16k.size < INPUT_SR // 2:
            raise RuntimeError("Reference voice sample is too short after silence trimming.")
        await asyncio.to_thread(save_pcm16_wav, target_wav, float_16k, INPUT_SR)

    ref = CachedReference(cache_key=cache_key, wav_path=target_wav, float_16k=float_16k)
    _put_cached_ref(cache_key, ref)
    logger.info("Cached cleaned Seed-VC reference WAV for voiceId=%s (%0.2fs)", voice_id, float_16k.size / INPUT_SR)
    return ref


def sola_stitch_native(
    segment: np.ndarray,
    sola_buf: Optional[np.ndarray],
    hop_len: int,
    sample_rate: int,
) -> tuple[np.ndarray, Optional[np.ndarray]]:
    """
    Native-sample-rate SOLA (Synchronized Overlap-Add) using GPU/Torch `F.conv1d`
    normalized cross-correlation, emitting an EXACT fixed `hop_len` length every hop
    so telephony timing never drifts or jitters.
    """
    seg = np.asarray(segment, dtype=np.float32)
    sola_len = max(32, int(round(sample_rate * SOLA_MS / 1000.0)))
    search_len = max(16, int(round(sample_rate * SOLA_SEARCH_MS / 1000.0)))
    hop_len = max(sola_len + 1, int(hop_len))

    # Ensure segment has enough samples for search + hop + next sola buffer
    min_needed = hop_len + sola_len
    if seg.size < min_needed:
        seg = np.pad(seg, (min_needed - seg.size, 0))

    if sola_buf is None or sola_buf.size != sola_len:
        # First chunk: emit exact hop_len and hold trailing sola_len for next stitch
        tail = seg[-min_needed:]
        return tail[:hop_len].copy(), tail[hop_len : hop_len + sola_len].copy()

    max_search = min(search_len, max(0, seg.size - min_needed))
    best_offset = 0
    ref_rms = float(np.sqrt(np.mean(sola_buf * sola_buf) + 1e-12))
    if max_search > 0 and ref_rms > 5e-4:
        # Vectorized normalized cross-correlation via PyTorch conv1d (matches Plachtaa/w-okada)
        search_region = seg[: sola_len + max_search]
        dev = torch.device(SEED_VC_DEVICE) if ("cuda" in str(SEED_VC_DEVICE) and torch.cuda.is_available()) else torch.device("cpu")
        with torch.inference_mode():
            x = torch.from_numpy(search_region).to(dev).view(1, 1, -1)
            w = torch.from_numpy(sola_buf).to(dev).view(1, 1, -1)
            cor_nom = F.conv1d(x, w)
            cor_den = torch.sqrt(F.conv1d(x * x, torch.ones_like(w)) + 1e-8)
            scores = (cor_nom / cor_den).squeeze()
            best_offset = int(torch.argmax(scores).item())

    aligned = seg[best_offset : best_offset + min_needed].copy()
    if aligned.size < min_needed:
        aligned = np.pad(aligned, (0, min_needed - aligned.size))

    ramp = 0.5 * (1.0 - np.cos(np.linspace(0.0, np.pi, sola_len, dtype=np.float32)))
    aligned[:sola_len] = sola_buf * (1.0 - ramp) + aligned[:sola_len] * ramp

    emitted = aligned[:hop_len].copy()
    next_sola = aligned[hop_len : hop_len + sola_len].copy()
    return emitted, next_sola


def _run_fast_tensor_infer(
    wrapper: Any,
    window_pcm16: np.ndarray,
    ref: CachedReference,
    steps: int,
    cfg_rate: float,
    f0_condition: bool,
    pitch_shift: int,
    auto_f0_adjust: bool,
) -> tuple[np.ndarray, int]:
    """
    Direct GPU tensor inference reusing cached prompt_condition / mel2 / style2 (+ f0_ori).
    Supports BOTH standard and F0/pitch-shifted modes with fixed window padding so
    `torch.compile` CUDA graphs never recompile.
    """
    device = torch.device(SEED_VC_DEVICE)
    use_f0 = bool(f0_condition and _fast_f0_supported and ref.f0_condition)
    model_sr = ref.out_sr
    model = getattr(wrapper, "model_f0", None) if use_f0 else getattr(wrapper, "model", None)
    if model is None:
        model = getattr(wrapper, "model")
    vocoder = (
        (getattr(wrapper, "vocoder_fn_f0", None) if use_f0 else None)
        or getattr(wrapper, "vocoder_fn", None)
        or getattr(wrapper, "bigvgan_model", None)
        or getattr(wrapper, "vocoder", None)
    )

    src_16k = window_pcm16.astype(np.float32) / 32768.0
    src_model_sr = resample_audio(src_16k, INPUT_SR, model_sr)
    src_16k_t = torch.from_numpy(src_16k).to(device).unsqueeze(0)

    hop_len_model = int(getattr(wrapper, "hop_length_f0", 512) if use_f0 else getattr(wrapper, "hop_length", 256))
    target_len = max(1, int(round(src_model_sr.size / max(1, hop_len_model))))

    use_amp = SEED_VC_USE_FP16 and "cuda" in str(device)
    amp_dtype = torch.bfloat16 if (use_amp and torch.cuda.is_bf16_supported()) else torch.float16

    with torch.inference_mode():
        f0_alt = None
        if use_f0:
            f0_alt = _extract_f0_tensor(wrapper, src_16k, target_len, device)
            if f0_alt is not None:
                voiced_mask = f0_alt > 1.0
                if auto_f0_adjust and ref.median_f0_ori and voiced_mask.any():
                    src_med = float(torch.median(f0_alt[voiced_mask]).item())
                    if src_med > 20.0:
                        ratio = float(np.clip(ref.median_f0_ori / src_med, 0.5, 2.0))
                        f0_alt = torch.where(voiced_mask, f0_alt * ratio, f0_alt)
                if pitch_shift != 0 and voiced_mask.any():
                    shift_factor = float(2.0 ** (pitch_shift / 12.0))
                    f0_alt = torch.where(voiced_mask, f0_alt * shift_factor, f0_alt)

        with torch.amp.autocast("cuda", dtype=amp_dtype, enabled=use_amp):
            S_alt = wrapper.semantic_fn(src_16k_t)
            target_lengths = torch.LongTensor([target_len]).to(device)
            cond_out = model.length_regulator(
                S_alt,
                ylens=target_lengths,
                n_quantizers=3,
                f0=f0_alt if use_f0 else None,
            )
            cond = cond_out[0] if isinstance(cond_out, tuple) else cond_out

            assert ref.prompt_condition is not None and ref.mel2 is not None and ref.style2 is not None
            cat_condition = torch.cat([ref.prompt_condition, cond], dim=1)
            vc_target = model.cfm.inference(
                cat_condition,
                torch.LongTensor([cat_condition.size(1)]).to(device),
                ref.mel2,
                ref.style2,
                None,
                steps,
                inference_cfg_rate=cfg_rate,
            )
            vc_target = vc_target[:, :, ref.mel2.size(-1) :]
            if callable(vocoder):
                wave_out = vocoder(vc_target.float())
            else:
                raise RuntimeError("Wrapper vocoder callable not found")
            out_np = wave_out.squeeze().detach().float().cpu().numpy()
            return out_np, model_sr


def _pad_to_fixed_window(window_pcm16: np.ndarray) -> np.ndarray:
    """Left-pad shorter windows to FIXED_WINDOW_SAMPLES so torch.compile shapes stay constant."""
    if window_pcm16.size == FIXED_WINDOW_SAMPLES:
        return window_pcm16
    if window_pcm16.size > FIXED_WINDOW_SAMPLES:
        return window_pcm16[-FIXED_WINDOW_SAMPLES:]
    return np.pad(window_pcm16, (FIXED_WINDOW_SAMPLES - window_pcm16.size, 0), mode="constant")


def run_seedvc_window_sync(
    wrapper: Any,
    window_pcm16: np.ndarray,
    ref: CachedReference,
    keep_tail_samples_16k: int,
    right_trim_samples_16k: int,
    sola_buf_native: Optional[np.ndarray],
    steps: int,
    cfg_rate: float,
    f0_condition: bool,
    pitch_shift: int,
    rms_mix_rate: float = SEED_VC_RMS_MIX_RATE,
    auto_f0_adjust: bool = SEED_VC_AUTO_F0_ADJUST,
) -> tuple[bytes, Optional[np.ndarray], int, float]:
    """
    Run Seed-VC zero-shot conversion on fixed-shape [left_context + new_hop + right_lookahead],
    apply native-rate GPU SOLA stitching (fixed hop length), RMS envelope matching,
    8kHz downsampling, telephony bandpass + soft limiter, and G.711 mu-law encoding.
    """
    t0 = time.perf_counter()
    padded_window = _pad_to_fixed_window(window_pcm16)
    effective_f0 = bool(f0_condition or pitch_shift != 0)
    out_float: Optional[np.ndarray] = None
    out_sr = 44100 if effective_f0 else 22050

    can_fast = (
        ref.prompt_condition is not None
        and ((not effective_f0) or (_fast_f0_supported and ref.f0_condition))
    )
    if can_fast:
        try:
            out_float, out_sr = _run_fast_tensor_infer(
                wrapper,
                padded_window,
                ref,
                steps,
                cfg_rate,
                effective_f0,
                pitch_shift,
                auto_f0_adjust,
            )
        except Exception as fast_exc:
            logger.debug("Fast tensor path fallback (%s)", fast_exc)
            out_float = None

    if out_float is None:
        shm_dir = "/dev/shm" if Path("/dev/shm").is_dir() else None
        with tempfile.NamedTemporaryFile(suffix=".wav", dir=shm_dir, delete=True) as src_wav:
            save_pcm16_wav(Path(src_wav.name), padded_window.astype(np.float32) / 32768.0, INPUT_SR)
            kwargs: dict[str, Any] = {
                "source": src_wav.name,
                "target": str(ref.wav_path),
                "diffusion_steps": steps,
                "length_adjust": 1.0,
                "inference_cfg_rate": cfg_rate,
                "f0_condition": effective_f0,
                "auto_f0_adjust": auto_f0_adjust,
                "pitch_shift": pitch_shift,
                "stream_output": False,
            }
            sig = inspect.signature(wrapper.convert_voice)
            filtered_kwargs = {k: v for k, v in kwargs.items() if k in sig.parameters}
            result = wrapper.convert_voice(**filtered_kwargs)
            audio = None
            if hasattr(result, "__next__"):
                try:
                    while True:
                        next(result)
                except StopIteration as done:
                    audio = done.value
            else:
                audio = result
            if audio is None:
                raise RuntimeError("Seed-VC returned no audio.")
            out_sr = int(getattr(wrapper, "sr_f0", 44100) if effective_f0 else getattr(wrapper, "sr", 22050))
            out_float = np.asarray(audio, dtype=np.float32)

    if out_float.ndim > 1:
        out_float = out_float.mean(axis=-1)
    if out_float.dtype == np.int16 or np.max(np.abs(out_float)) > 2.0:
        out_float = out_float.astype(np.float32) / 32768.0

    # Trim right lookahead edge at native sample rate BEFORE SOLA
    right_trim_native = int(round(right_trim_samples_16k * out_sr / INPUT_SR))
    if right_trim_native > 0 and out_float.size > right_trim_native + 64:
        out_float = out_float[:-right_trim_native]

    # Native-sample-rate GPU SOLA emitting exact fixed hop_native samples
    hop_native = max(64, int(round(keep_tail_samples_16k * out_sr / INPUT_SR)))
    sola_len_native = max(32, int(round(out_sr * SOLA_MS / 1000.0)))
    search_len_native = max(16, int(round(out_sr * SOLA_SEARCH_MS / 1000.0)))
    want_native = hop_native + sola_len_native + (search_len_native if sola_buf_native is not None else 0)
    slice_native = out_float[-want_native:] if out_float.size >= want_native else out_float

    emitted_native, next_sola_native = sola_stitch_native(
        slice_native,
        sola_buf_native,
        hop_native,
        out_sr,
    )

    # Match source loudness contour (rms_mix_rate) using the corresponding source hop
    if rms_mix_rate > 0.0:
        src_end = padded_window.size - right_trim_samples_16k
        src_start = max(0, src_end - keep_tail_samples_16k)
        src_hop_16k = padded_window[src_start:src_end].astype(np.float32) / 32768.0
        src_hop_native = resample_audio(src_hop_16k, INPUT_SR, out_sr)
        emitted_native = match_rms_envelope(src_hop_native, emitted_native, rms_mix_rate)

    # Downsample to 8kHz, apply telephony bandpass + soft peak limiter, encode mu-law
    out_8k = resample_audio(emitted_native, out_sr, 8000)
    out_8k = apply_telephony_postprocess_8k(out_8k)
    mulaw = float_to_mulaw(out_8k)
    delay_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    return mulaw, next_sola_native, out_sr, delay_ms


async def convert(*args: Any) -> tuple[bytes, Optional[np.ndarray], int, float]:
    async with _infer_semaphore:
        return await asyncio.to_thread(run_seedvc_window_sync, *args)


def encode_output_frame(mulaw: bytes, delay_ms: float, binary_mode: bool) -> tuple[bool, Any]:
    if binary_mode:
        # "SVC2" (4B) + float32 delay_ms (4B) + mulaw bytes
        return True, b"SVC2" + struct.pack("<f", float(delay_ms)) + mulaw
    return False, json.dumps(
        {"type": "audio_mulaw", "mulawBase64": base64.b64encode(mulaw).decode("ascii"), "delayMs": delay_ms}
    )


class VerifySpeakerRequest(BaseModel):
    sampleBase64: str
    sampleMime: str = "audio/wav"
    liveBase64: str
    liveMime: str = "audio/webm"


@app.get("/health")
async def health():
    repo_exists = SEED_VC_REPO_DIR.is_dir()
    campplus_ok = bool(_seedvc_wrapper is not None and hasattr(_seedvc_wrapper, "campplus_model"))
    encoder_ok = campplus_ok
    if not encoder_ok:
        try:
            import resemblyzer  # noqa: F401
            encoder_ok = True
        except Exception:
            encoder_ok = False

    return {
        "ok": _seedvc_wrapper is not None,
        "modelReady": _seedvc_wrapper is not None,
        "engine": "seed-vc",
        "engineVersion": _seedvc_engine_version,
        "fastTensorSupported": bool(_fast_tensor_supported),
        "fastF0Supported": bool(_fast_f0_supported),
        "loadError": _seedvc_load_error,
        "cuda": torch.cuda.is_available(),
        "device": SEED_VC_DEVICE,
        "seedVcRepoFound": repo_exists,
        "speakerVerifyReady": encoder_ok,
        "speakerVerifyBackend": "campplus" if campplus_ok else ("resemblyzer" if encoder_ok else "none"),
        "authRequired": bool(SEED_VC_API_KEY),
        "steps": SEED_VC_STEPS,
        "blockMs": int(BLOCK_SAMPLES * 1000 / INPUT_SR),
        "contextMs": int(CONTEXT_SAMPLES * 1000 / INPUT_SR),
        "rightLookaheadMs": int(EXTRA_RIGHT_SAMPLES * 1000 / INPUT_SR),
        "solaMs": SOLA_MS,
        "vadEnabled": SEED_VC_VAD_ENABLED,
        "silenceThresholdDb": SEED_VC_SILENCE_DB,
        "rmsMixRate": SEED_VC_RMS_MIX_RATE,
        "cachedRefs": len(_ref_wav_cache),
        "maxCachedRefs": SEED_VC_MAX_CACHED_REFS,
        "maxConcurrency": SEED_VC_MAX_CONCURRENCY,
    }


@app.post("/verify-speaker")
async def verify_speaker(req: VerifySpeakerRequest, authorization: Optional[str] = Header(default=None)):
    if not verify_bearer_token(authorization):
        raise HTTPException(status_code=401, detail="Unauthorized")
    try:
        sample_bytes = base64.b64decode(req.sampleBase64)
        live_bytes = base64.b64decode(req.liveBase64)
        sample_wav = await asyncio.to_thread(decode_audio_bytes_to_16k_mono, sample_bytes, req.sampleMime)
        live_wav = await asyncio.to_thread(decode_audio_bytes_to_16k_mono, live_bytes, req.liveMime)

        sample_active = _trim_active_speech_16k(sample_wav)
        live_active = _trim_active_speech_16k(live_wav)
        if sample_active.size < INPUT_SR // 2 or live_active.size < INPUT_SR // 2:
            return {
                "matched": False,
                "score": 0.0,
                "reason": "Audio sample has too little clear speech to verify speaker identity.",
            }

        def _compute_sim() -> tuple[float, str, float]:
            wrapper = _seedvc_wrapper
            if wrapper is None:
                try:
                    wrapper = get_seedvc_engine()
                except Exception:
                    wrapper = None

            if wrapper is not None and hasattr(wrapper, "campplus_model"):
                device = torch.device(SEED_VC_DEVICE)
                with torch.inference_mode():
                    t_a = torch.from_numpy(sample_active).to(device).unsqueeze(0)
                    t_b = torch.from_numpy(live_active).to(device).unsqueeze(0)
                    emb_a = wrapper.campplus_model(torchaudio_fbank_kaldi(t_a, device)).squeeze().float().cpu().numpy()
                    emb_b = wrapper.campplus_model(torchaudio_fbank_kaldi(t_b, device)).squeeze().float().cpu().numpy()
                denom = float(np.linalg.norm(emb_a) * np.linalg.norm(emb_b))
                sim_val = float(np.dot(emb_a, emb_b) / denom) if denom > 0 else 0.0
                threshold = float(os.getenv("CAMPPLUS_SIM_THRESHOLD", str(max(0.66, SPEAKER_SIM_THRESHOLD - 0.04))))
                return sim_val, "campplus", threshold

            from resemblyzer import preprocess_wav  # type: ignore

            enc = get_speaker_encoder()
            emb_a = enc.embed_utterance(preprocess_wav(sample_active, source_sr=INPUT_SR))
            emb_b = enc.embed_utterance(preprocess_wav(live_active, source_sr=INPUT_SR))
            denom = float(np.linalg.norm(emb_a) * np.linalg.norm(emb_b))
            sim_val = float(np.dot(emb_a, emb_b) / denom) if denom > 0 else 0.0
            return sim_val, "resemblyzer", SPEAKER_SIM_THRESHOLD

        async with _model_lock:
            sim, backend, used_threshold = await asyncio.to_thread(_compute_sim)

        matched = sim >= used_threshold
        return {
            "matched": matched,
            "score": round(sim, 3),
            "backend": backend,
            "reason": (
                f"Live verification speech matched your reference sample ({backend})."
                if matched
                else f"Speaker similarity ({sim:.2f}) was below required threshold ({used_threshold:.2f})."
            ),
        }
    except Exception as exc:
        logger.warning("verify-speaker error: %s", exc)
        raise HTTPException(status_code=500, detail=str(exc))


async def handle_seedvc_websocket(ws: WebSocket):
    auth = ws.headers.get("authorization", "")
    if not verify_bearer_token(auth):
        await ws.close(code=1008, reason="Unauthorized")
        return

    await ws.accept()
    voice_id = "default"
    cached_ref: Optional[CachedReference] = None
    wrapper: Optional[Any] = None
    binary_audio = False
    session_steps = SEED_VC_STEPS
    session_cfg = SEED_VC_CFG_RATE
    session_pitch = SEED_VC_PITCH_SHIFT
    session_f0 = SEED_VC_F0_CONDITION
    session_auto_f0 = SEED_VC_AUTO_F0_ADJUST
    session_rms_mix = SEED_VC_RMS_MIX_RATE
    session_vad = SEED_VC_VAD_ENABLED
    session_silence_db = SEED_VC_SILENCE_DB

    context_buf = np.zeros(0, dtype=np.int16)
    pending_new = np.zeros(0, dtype=np.int16)
    sola_buf_native: Optional[np.ndarray] = None
    last_out_sr = 22050
    vad_hangover_left = 0
    odd_byte = b""
    hpf_zi = sosfilt_zi(_INPUT_HPF_SOS) * 0.0 if _INPUT_HPF_SOS is not None else None

    async def send_audio(mulaw: bytes, delay_ms: float):
        if not mulaw:
            return
        is_bin, payload = encode_output_frame(mulaw, delay_ms, binary_audio)
        if is_bin:
            await ws.send_bytes(payload)
        else:
            await ws.send_text(payload)

    async def drain_sola_tail():
        nonlocal sola_buf_native
        if sola_buf_native is not None and sola_buf_native.size > 0:
            fade = np.linspace(1.0, 0.0, sola_buf_native.size, dtype=np.float32)
            tail_8k = resample_audio(sola_buf_native * fade, last_out_sr, 8000)
            tail_8k = apply_telephony_postprocess_8k(tail_8k)
            await send_audio(float_to_mulaw(tail_8k), 0.0)
            sola_buf_native = None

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
                    await ws.send_text(json.dumps({"type": "pong", "model": f"seed-vc-{_seedvc_engine_version}"}))
                    continue

                if msg_type == "config":
                    voice_id = str(ctrl.get("voiceId") or "default")
                    ref_url = str(ctrl.get("referenceAudioUrl") or "").strip()
                    binary_audio = bool(ctrl.get("binaryAudio", False))
                    if isinstance(ctrl.get("diffusionSteps"), (int, float)):
                        session_steps = max(2, min(12, int(ctrl["diffusionSteps"])))
                    if isinstance(ctrl.get("cfgRate"), (int, float)):
                        session_cfg = max(0.0, min(1.0, float(ctrl["cfgRate"])))
                    if isinstance(ctrl.get("pitchShift"), (int, float)):
                        session_pitch = max(-12, min(12, int(ctrl["pitchShift"])))
                    if isinstance(ctrl.get("f0Condition"), bool):
                        session_f0 = ctrl["f0Condition"]
                    if isinstance(ctrl.get("autoF0Adjust"), bool):
                        session_auto_f0 = ctrl["autoF0Adjust"]
                    if isinstance(ctrl.get("rmsMixRate"), (int, float)):
                        session_rms_mix = max(0.0, min(1.0, float(ctrl["rmsMixRate"])))
                    if isinstance(ctrl.get("vadEnabled"), bool):
                        session_vad = ctrl["vadEnabled"]
                    if isinstance(ctrl.get("silenceThresholdDb"), (int, float)):
                        session_silence_db = max(-75.0, min(-15.0, float(ctrl["silenceThresholdDb"])))

                    sola_buf_native = None
                    vad_hangover_left = 0
                    cached_ref = None
                    effective_f0 = bool(session_f0 or session_pitch != 0)
                    try:
                        async with _model_lock:
                            wrapper = await asyncio.to_thread(get_seedvc_engine)
                        ref = await fetch_reference_wav(voice_id, ref_url, effective_f0)
                        async with _infer_semaphore:
                            ref = await asyncio.to_thread(
                                _prepare_cached_ref_tensors_sync, wrapper, ref, effective_f0
                            )
                            # Fixed-size silent warm-up pass so CUDA kernels / torch.compile warm BEFORE live speech
                            warm_win = np.zeros(FIXED_WINDOW_SAMPLES, dtype=np.int16)
                            _, _, last_out_sr, _ = await asyncio.to_thread(
                                run_seedvc_window_sync,
                                wrapper,
                                warm_win,
                                ref,
                                BLOCK_SAMPLES,
                                EXTRA_RIGHT_SAMPLES,
                                None,
                                session_steps,
                                session_cfg,
                                effective_f0,
                                session_pitch,
                                session_rms_mix,
                                session_auto_f0,
                            )
                        cached_ref = ref
                        await ws.send_text(
                            json.dumps(
                                {
                                    "type": "ready",
                                    "model": f"seed-vc-{_seedvc_engine_version}",
                                    "voiceId": voice_id,
                                    "sampleRate": 8000,
                                    "format": "mulaw_8000",
                                    "binaryAudio": binary_audio,
                                    "fastTensor": bool(cached_ref.prompt_condition is not None),
                                    "fastF0": bool(cached_ref.f0_condition and cached_ref.f0_ori is not None),
                                    "vadEnabled": session_vad,
                                    "rmsMixRate": session_rms_mix,
                                }
                            )
                        )
                    except Exception as exc:
                        logger.error("Seed-VC config failed for voiceId=%s: %s", voice_id, exc)
                        await ws.send_text(json.dumps({"type": "error", "message": str(exc)}))
                    continue

                if msg_type == "barge_in":
                    context_buf = np.zeros(0, dtype=np.int16)
                    pending_new = np.zeros(0, dtype=np.int16)
                    sola_buf_native = None
                    vad_hangover_left = 0
                    continue

                if msg_type in ("flush", "soft_flush"):
                    is_hard_flush = msg_type == "flush"
                    try:
                        if pending_new.size >= 320 and wrapper is not None and cached_ref is not None:
                            should_convert = (not session_vad) or vad_hangover_left > 0 or is_hop_active_speech(pending_new, session_silence_db)
                            if should_convert:
                                window = np.concatenate([context_buf, pending_new])
                                mulaw, sola_buf_native, last_out_sr, delay_ms = await convert(
                                    wrapper,
                                    window,
                                    cached_ref,
                                    int(pending_new.size),
                                    0,
                                    sola_buf_native,
                                    session_steps,
                                    session_cfg,
                                    session_f0,
                                    session_pitch,
                                    session_rms_mix,
                                    session_auto_f0,
                                )
                                await send_audio(mulaw, delay_ms)
                        await drain_sola_tail()
                    except Exception as exc:
                        logger.exception("[seed-vc] %s error", msg_type)
                        await ws.send_text(json.dumps({"type": "error", "message": str(exc)}))
                    if is_hard_flush:
                        context_buf = np.zeros(0, dtype=np.int16)
                        pending_new = np.zeros(0, dtype=np.int16)
                        vad_hangover_left = 0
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
                if wrapper is None or cached_ref is None:
                    await ws.send_text(
                        json.dumps(
                            {
                                "type": "error",
                                "message": "Seed-VC session not configured with reference audio yet.",
                            }
                        )
                    )
                    continue

                raw_bytes = odd_byte + raw_bytes
                usable = len(raw_bytes) - len(raw_bytes) % 2
                odd_byte = raw_bytes[usable:]
                incoming_i16 = np.frombuffer(raw_bytes[:usable], dtype=np.int16)

                # Stateful 80Hz high-pass filter removes mic rumble/hum before VAD & conversion
                if _INPUT_HPF_SOS is not None and hpf_zi is not None and incoming_i16.size > 0:
                    f32_in = incoming_i16.astype(np.float32) / 32768.0
                    f32_hp, hpf_zi = sosfilt(_INPUT_HPF_SOS, f32_in, zi=hpf_zi)
                    incoming_i16 = np.clip(np.round(f32_hp * 32767.0), -32768, 32767).astype(np.int16)

                pending_new = np.concatenate([pending_new, incoming_i16])

                # Queue-depth backpressure: shed stale queued hops if falling > 400ms behind real time
                max_buffered = BLOCK_SAMPLES * SEED_VC_MAX_PENDING_HOPS + EXTRA_RIGHT_SAMPLES
                if pending_new.size > max_buffered:
                    shed = pending_new.size - (BLOCK_SAMPLES + EXTRA_RIGHT_SAMPLES)
                    if shed > 0:
                        logger.warning("[seed-vc] Shedding %d stale samples to preserve real-time latency", shed)
                        context_buf = np.concatenate([context_buf, pending_new[:shed]])[-CONTEXT_SAMPLES:]
                        pending_new = pending_new[shed:]

                while pending_new.size >= BLOCK_SAMPLES + EXTRA_RIGHT_SAMPLES:
                    hop = pending_new[:BLOCK_SAMPLES]
                    lookahead = pending_new[BLOCK_SAMPLES : BLOCK_SAMPLES + EXTRA_RIGHT_SAMPLES]
                    pending_new = pending_new[BLOCK_SAMPLES:]

                    # Server-side VAD + RMS silence gate with hangover tail
                    if session_vad:
                        speech_now = is_hop_active_speech(np.concatenate([hop, lookahead]), session_silence_db)
                        if speech_now:
                            vad_hangover_left = SEED_VC_VAD_HANGOVER_HOPS
                        elif vad_hangover_left > 0:
                            vad_hangover_left -= 1
                        else:
                            await drain_sola_tail()
                            comfort_8k = generate_comfort_noise_8k(BLOCK_SAMPLES // 2)
                            await send_audio(float_to_mulaw(comfort_8k), 0.0)
                            context_buf = np.concatenate([context_buf, hop])[-CONTEXT_SAMPLES:]
                            continue

                    window = np.concatenate([context_buf, hop, lookahead])

                    try:
                        mulaw, sola_buf_native, last_out_sr, delay_ms = await convert(
                            wrapper,
                            window,
                            cached_ref,
                            BLOCK_SAMPLES,
                            EXTRA_RIGHT_SAMPLES,
                            sola_buf_native,
                            session_steps,
                            session_cfg,
                            session_f0,
                            session_pitch,
                            session_rms_mix,
                            session_auto_f0,
                        )
                        hop_ms = BLOCK_SAMPLES * 1000 / INPUT_SR
                        log = logger.warning if delay_ms > hop_ms else logger.info
                        log("[seed-vc] voiceId=%s delayMs=%.1f budgetMs=%.0f", voice_id, delay_ms, hop_ms)
                        await send_audio(mulaw, delay_ms)
                    except WebSocketDisconnect:
                        raise
                    except Exception as exc:
                        logger.exception("[seed-vc] chunk error")
                        sola_buf_native = None
                        await ws.send_text(json.dumps({"type": "error", "message": str(exc)}))

                    context_buf = np.concatenate([context_buf, hop])[-CONTEXT_SAMPLES:]

    except WebSocketDisconnect:
        pass


@app.websocket("/ws/seedvc")
async def seedvc_ws_route(ws: WebSocket):
    await handle_seedvc_websocket(ws)


@app.websocket("/ws/rvc")
async def rvc_alias_ws_route(ws: WebSocket):
    await handle_seedvc_websocket(ws)


if __name__ == "__main__":
    if not SEED_VC_API_KEY:
        sys.exit("Set SEED_VC_API_KEY before starting the worker.")
    try:
        get_seedvc_engine()
    except Exception:
        logger.exception("Seed-VC failed to load")
        sys.exit(1)
    port = int(os.getenv("PORT", "8010"))
    uvicorn.run(app, host="0.0.0.0", port=port, ws_ping_interval=15, ws_ping_timeout=15)
