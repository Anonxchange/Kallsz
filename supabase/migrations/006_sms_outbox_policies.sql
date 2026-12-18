-- Allow users to update (retry) and delete their own SMS messages (e.g. failed Outbox items)
drop policy if exists "sms_messages_own_update" on public.sms_messages;
create policy "sms_messages_own_update" on public.sms_messages
  for update to authenticated
  using (
    public.is_active_member(workspace_id)
    and (
      owner_user_id = auth.uid()
      or (owner_user_id is null and handled_by_uid = auth.uid())
    )
  )
  with check (
    public.is_active_member(workspace_id)
    and (
      owner_user_id = auth.uid()
      or (owner_user_id is null and handled_by_uid = auth.uid())
    )
  );

drop policy if exists "sms_messages_own_delete" on public.sms_messages;
create policy "sms_messages_own_delete" on public.sms_messages
  for delete to authenticated
  using (
    public.is_active_member(workspace_id)
    and (
      owner_user_id = auth.uid()
      or (owner_user_id is null and handled_by_uid = auth.uid())
    )
  );
