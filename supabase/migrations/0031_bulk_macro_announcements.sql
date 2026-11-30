begin;

alter table public.macro_announcement_jobs add column batch_id uuid;
create index macro_announcement_jobs_batch on public.macro_announcement_jobs (batch_id, submission_id)
  where batch_id is not null;

create or replace function private.enqueue_macro_announcement() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.macro_announcement_jobs(submission_id, level_id, macro_author, batch_id)
  values (new.submission_id, new.level_id, new.macro_author,
          nullif(current_setting('gdmacros.macro_announcement_batch', true), '')::uuid)
  on conflict do nothing;
  return new;
end;
$$;

-- Reuse the usual role checks, row locks and notifications. All jobs become
-- visible to the webhook worker at once when this transaction commits.
create function public.finish_processing_batch(p_ids uuid[], p_trial_actor uuid default null)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_id uuid;
  v_result jsonb := '{}'::jsonb;
  v_outcome jsonb;
  v_previous_batch text := current_setting('gdmacros.macro_announcement_batch', true);
begin
  perform set_config('gdmacros.macro_announcement_batch', gen_random_uuid()::text, true);
  for v_id in select distinct id from unnest(p_ids) as id order by id loop
    if p_trial_actor is null then
      v_outcome := to_jsonb(public.finish_processing(v_id));
    else
      v_outcome := public.trial_mod_staff_rpc(p_trial_actor, 'finish_processing', jsonb_build_object('p_id', v_id));
    end if;
    v_result := v_result || jsonb_build_object(v_id::text, v_outcome);
  end loop;
  perform set_config('gdmacros.macro_announcement_batch', coalesce(v_previous_batch, ''), true);
  return v_result;
end;
$$;
revoke all on function public.finish_processing_batch(uuid[], uuid) from public, anon;
grant execute on function public.finish_processing_batch(uuid[], uuid) to authenticated, service_role;

create or replace function public.claim_macro_announcement(p_submission_id uuid default null)
returns setof public.macro_announcement_jobs
language sql security definer set search_path = '' as $$
  with candidate as (
    select job.submission_id, job.batch_id, gen_random_uuid() as lease
    from public.macro_announcement_jobs job
    where job.sent_at is null and job.available_at <= now()
      and (
        p_submission_id is null or job.submission_id = p_submission_id or
        job.batch_id = (select batch_id from public.macro_announcement_jobs where submission_id = p_submission_id)
      )
      -- Only the first member can acquire the batch lease, even when another
      -- worker skips that member's lock. Older individual jobs still work.
      and not exists (
        select from public.macro_announcement_jobs first_member
        where first_member.batch_id = job.batch_id and first_member.submission_id < job.submission_id
      )
    order by job.created_at, job.submission_id for update of job skip locked limit 1
  )
  update public.macro_announcement_jobs job
  set lease_id = candidate.lease, attempts = job.attempts + 1, available_at = now() + interval '5 minutes'
  from candidate
  where job.submission_id = candidate.submission_id or job.batch_id = candidate.batch_id
  returning job.*;
$$;

commit;
