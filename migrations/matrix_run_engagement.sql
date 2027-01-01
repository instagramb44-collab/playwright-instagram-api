-- Matrix Run engagement metrics queue.
-- Apply to the reeldata-platform project. This is separate from the published-date Fast queue.

create or replace function public.reeldata_matrix_claim_next(p_user_id uuid, p_worker_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare v_item public.scraper_job_items%rowtype;
begin
  -- Recover work abandoned by a helper that stopped heartbeating.
  update public.scraper_job_items i
  set status='pending', locked_at=null, locked_by=null,
      available_at=now(),
      error_message='Previous Local Helper lease expired; returned to queue.'
  where i.user_id=p_user_id
    and i.item_type='engagement_metrics'
    and i.status='processing'
    and i.locked_at < now() - interval '90 seconds'
    and exists (
      select 1 from public.scraper_jobs j
      where j.id=i.job_id and j.user_id=p_user_id
        and j.job_type='matrix_run' and j.status <> 'cancelled'
    );

  select i.* into v_item
  from public.scraper_job_items i
  join public.scraper_jobs j on j.id=i.job_id and j.user_id=i.user_id
  where i.user_id=p_user_id
    and i.item_type='engagement_metrics'
    and i.status='pending'
    and i.available_at <= now()
    and j.job_type='matrix_run'
    and j.status <> 'cancelled'
  order by i.created_at
  for update of i skip locked
  limit 1;

  if not found then return null; end if;

  update public.scraper_job_items
  set status='processing', attempt_count=attempt_count+1,
      locked_at=now(), locked_by=p_worker_id, error_message=null
  where id=v_item.id
  returning * into v_item;

  update public.scraper_jobs
  set status='processing', started_at=coalesce(started_at,now())
  where id=v_item.job_id and user_id=p_user_id and status='queued';

  return to_jsonb(v_item);
end;
$$;

create or replace function public.reeldata_matrix_claim_resume(
  p_user_id uuid, p_item_id uuid, p_worker_id text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare v_count integer;
begin
  update public.scraper_job_items
  set status='processing', locked_at=now(), locked_by=p_worker_id
  where id=p_item_id and user_id=p_user_id
    and item_type='engagement_metrics'
    and exists (
      select 1 from public.scraper_jobs j
      where j.id=scraper_job_items.job_id
        and j.user_id=p_user_id
        and j.job_type='matrix_run'
        and j.status <> 'cancelled'
    )
    and (
      status='pending'
      or (status='processing' and locked_by=p_worker_id)
    );
  get diagnostics v_count = row_count;
  return v_count=1;
end;
$$;

create or replace function public.reeldata_matrix_heartbeat(
  p_user_id uuid, p_worker_id text, p_item_ids uuid[]
)
returns uuid[]
language plpgsql
security definer
set search_path = public
as $$
declare v_ids uuid[];
begin
  with renewed as (
    update public.scraper_job_items
    set locked_at=now()
    where user_id=p_user_id
      and item_type='engagement_metrics'
      and status='processing'
      and locked_by=p_worker_id
      and id=any(coalesce(p_item_ids,'{}'::uuid[]))
    returning id
  )
  select coalesce(array_agg(id),'{}'::uuid[]) into v_ids from renewed;
  return v_ids;
end;
$$;

create or replace function public.reeldata_matrix_submit_results(
  p_user_id uuid, p_worker_id text, p_results jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_result jsonb;
  v_item public.scraper_job_items%rowtype;
  v_job public.scraper_jobs%rowtype;
  v_meta jsonb;
  v_shortcode text;
  v_username text;
  v_likes bigint;
  v_comments bigint;
  v_shares bigint;
  v_reason text;
  v_status text;
  v_metrics jsonb;
  v_ack jsonb := '[]'::jsonb;
  v_target jsonb;
  v_analysis_id uuid;
  v_reels jsonb;
  v_new_reels jsonb;
  v_completed integer;
  v_failed integer;
  v_unfinished integer;
  v_skipped integer;
  v_job_status text;
begin
  if jsonb_typeof(p_results)<>'array'
     or jsonb_array_length(p_results)<1
     or jsonb_array_length(p_results)>5 then
    raise exception 'Submit between one and five Matrix Run results' using errcode='22023';
  end if;

  for v_result in select value from jsonb_array_elements(p_results)
  loop
    begin
      select * into v_item
      from public.scraper_job_items
      where id=(v_result->>'itemId')::uuid
        and user_id=p_user_id
        and item_type='engagement_metrics'
      for update;

      if not found then raise exception 'Matrix Run item not found'; end if;

      if v_item.status in ('completed','failed','skipped') then
        v_ack := v_ack || jsonb_build_array(jsonb_build_object(
          'itemId',v_item.id,'accepted',true,'alreadyFinal',true
        ));
        continue;
      end if;

      if v_item.status<>'processing' or v_item.locked_by<>p_worker_id then
        raise exception 'This Reel is not leased by this Matrix Helper';
      end if;

      select * into v_job
      from public.scraper_jobs
      where id=v_item.job_id and user_id=p_user_id and job_type='matrix_run'
      for update;
      if not found then raise exception 'Matrix Run task not found'; end if;

      if v_job.status='cancelled' then
        update public.scraper_job_items
        set status='skipped',processed_at=now(),locked_at=null,locked_by=null,
            error_message='Task was cancelled by the user.'
        where id=v_item.id;
        v_ack := v_ack || jsonb_build_array(jsonb_build_object(
          'itemId',v_item.id,'accepted',true,'cancelled',true
        ));
        continue;
      end if;

      v_meta := v_job.request_metadata #> array['item_metadata',v_item.normalized_url];
      v_shortcode := v_meta->>'shortcode';
      v_username := v_meta->>'username';
      if v_shortcode is null or v_result->>'shortcode' is distinct from v_shortcode then
        raise exception 'The submitted result does not match the exact Reel shortcode';
      end if;

      v_status := upper(coalesce(v_result->>'status',''));
      if v_status not in ('FOUND','FAILED') then
        raise exception 'Result status must be FOUND or FAILED';
      end if;

      v_likes := null;
      v_comments := null;
      v_shares := null;
      if v_result ? 'likes' and v_result->'likes' <> 'null'::jsonb then
        if jsonb_typeof(v_result->'likes') <> 'number' or (v_result->>'likes')::numeric < 0 then
          raise exception 'Likes must be a non-negative number or null';
        end if;
        v_likes := (v_result->>'likes')::bigint;
      end if;
      if v_result ? 'comments' and v_result->'comments' <> 'null'::jsonb then
        if jsonb_typeof(v_result->'comments') <> 'number' or (v_result->>'comments')::numeric < 0 then
          raise exception 'Comments must be a non-negative number or null';
        end if;
        v_comments := (v_result->>'comments')::bigint;
      end if;
      if v_result ? 'shares' and v_result->'shares' <> 'null'::jsonb then
        if jsonb_typeof(v_result->'shares') <> 'number' or (v_result->>'shares')::numeric < 0 then
          raise exception 'Shares must be a non-negative number or null';
        end if;
        v_shares := (v_result->>'shares')::bigint;
      end if;

      v_metrics := jsonb_strip_nulls(jsonb_build_object(
        'likes',v_likes,'comments',v_comments,'shares',v_shares
      ));

      if v_status='FOUND' and v_metrics='{}'::jsonb then
        raise exception 'FOUND result must contain at least one verified engagement metric';
      end if;

      v_reason := left(coalesce(nullif(trim(v_result->>'reason'),''),'No verified engagement metrics were exposed for this Reel.'),500);

      insert into public.scraper_results(
        job_item_id,user_id,content_type,source_url,canonical_url,
        platform_content_id,username,published_at,metrics,extracted_data,raw_data
      )
      values(
        v_item.id,p_user_id,'instagram_reel',v_item.input_url,v_item.normalized_url,
        v_shortcode,v_username,null,v_metrics,
        jsonb_build_object(
          'taskType','matrix_run',
          'engagementExtractionStatus',case when v_status='FOUND' then 'completed' else 'failed' end,
          'engagementMetrics',v_metrics,
          'engagementMetricsError',case when v_status='FAILED' then v_reason else null end,
          'shortcode',v_shortcode,
          'extractionSource','MATRIX_LOCAL'
        ),
        '{}'::jsonb
      )
      on conflict(job_item_id) do update set
        metrics=coalesce(scraper_results.metrics,'{}'::jsonb) || excluded.metrics,
        extracted_data=coalesce(public.scraper_results.extracted_data,'{}'::jsonb) || excluded.extracted_data,
        username=coalesce(excluded.username,public.scraper_results.username);

      if v_status='FOUND' then
        update public.scraper_job_items
        set status='completed',processed_at=now(),locked_at=null,locked_by=null,error_message=null
        where id=v_item.id;
      else
        update public.scraper_job_items
        set status='failed',processed_at=now(),locked_at=null,locked_by=null,error_message=v_reason
        where id=v_item.id;
      end if;

      for v_target in
        select value from jsonb_array_elements(
          coalesce(v_meta->'analysisTargets',
            jsonb_build_array(jsonb_build_object(
              'analysisId',v_meta->>'analysisId','shortcode',v_shortcode
            ))
          )
        )
      loop
        v_analysis_id := (v_target->>'analysisId')::uuid;
        select reels_data into v_reels
        from public.competitor_analysis_history
        where id=v_analysis_id and user_id=p_user_id
        for update;

        if found then
          select coalesce(jsonb_agg(
            case when
              coalesce(r->>'shortcode',r->>'reelShortcode',r->>'reel_shortcode')=v_shortcode
              or r->>'reelUrl' like '%/'||v_shortcode||'/%'
              or r->>'reel_url' like '%/'||v_shortcode||'/%'
              or r->>'url' like '%/'||v_shortcode||'/%'
              or r->>'permalink' like '%/'||v_shortcode||'/%'
            then
              r || jsonb_strip_nulls(jsonb_build_object(
                'likes',v_likes,
                'comments',v_comments,
                'shares',v_shares,
                'engagementMetricsStatus',case when v_status='FOUND' then 'completed' else 'failed' end,
                'engagementMetricsError',case when v_status='FAILED' then v_reason else null end
              ))
            else r end
            order by ord
          ),'[]'::jsonb)
          into v_new_reels
          from jsonb_array_elements(v_reels) with ordinality as a(r,ord);

          update public.competitor_analysis_history
          set reels_data=v_new_reels,updated_at=now()
          where id=v_analysis_id and user_id=p_user_id;
        end if;
      end loop;

      v_ack := v_ack || jsonb_build_array(jsonb_build_object('itemId',v_item.id,'accepted',true));
    exception when others then
      v_ack := v_ack || jsonb_build_array(jsonb_build_object(
        'itemId',v_result->>'itemId','accepted',false,'error',left(sqlerrm,240)
      ));
    end;
  end loop;

  for v_job in
    select distinct j.*
    from public.scraper_jobs j
    join public.scraper_job_items i on i.job_id=j.id
    where j.user_id=p_user_id and j.job_type='matrix_run'
      and i.item_type='engagement_metrics'
      and i.id in (
        select (x->>'itemId')::uuid
        from jsonb_array_elements(p_results) x
        where coalesce(x->>'itemId','') ~* '^[0-9a-f-]{36}$'
      )
  loop
    select
      count(*) filter(where status='completed'),
      count(*) filter(where status='failed'),
      count(*) filter(where status in ('pending','processing')),
      count(*) filter(where status='skipped')
    into v_completed,v_failed,v_unfinished,v_skipped
    from public.scraper_job_items
    where job_id=v_job.id and user_id=p_user_id and item_type='engagement_metrics';

    v_job_status := case
      when v_unfinished>0 then 'processing'
      when v_failed=0 and v_skipped=0 then 'completed'
      when v_completed=0 and v_failed>0 then 'failed'
      else 'partially_completed'
    end;

    update public.scraper_jobs
    set status=v_job_status,completed_items=v_completed,failed_items=v_failed,
        started_at=coalesce(started_at,now()),
        completed_at=case when v_unfinished=0 then now() else null end
    where id=v_job.id and user_id=p_user_id and status<>'cancelled';
  end loop;

  return jsonb_build_object('acknowledgements',v_ack);
end;
$$;

revoke all on function public.reeldata_matrix_claim_next(uuid,text) from public, anon, authenticated;
revoke all on function public.reeldata_matrix_claim_resume(uuid,uuid,text) from public, anon, authenticated;
revoke all on function public.reeldata_matrix_heartbeat(uuid,text,uuid[]) from public, anon, authenticated;
revoke all on function public.reeldata_matrix_submit_results(uuid,text,jsonb) from public, anon, authenticated;
grant execute on function public.reeldata_matrix_claim_next(uuid,text) to service_role;
grant execute on function public.reeldata_matrix_claim_resume(uuid,uuid,text) to service_role;
grant execute on function public.reeldata_matrix_heartbeat(uuid,text,uuid[]) to service_role;
grant execute on function public.reeldata_matrix_submit_results(uuid,text,jsonb) to service_role;
