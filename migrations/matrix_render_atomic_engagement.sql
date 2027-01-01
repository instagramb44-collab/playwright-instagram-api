-- Atomic, owner-scoped Matrix Run patch for shared Reel records.
-- Apply to the reeldata-platform Supabase project (not reeldata-sessions).
create or replace function public.reeldata_update_matrix_engagement(
  p_user_id uuid,
  p_analysis_id uuid,
  p_shortcode text,
  p_likes bigint default null,
  p_comments bigint default null,
  p_shares bigint default null,
  p_status text default 'completed',
  p_error text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_reels jsonb;
  v_updated_reels jsonb;
  v_match_count integer;
  v_patch jsonb;
begin
  if p_user_id is null or p_analysis_id is null
     or p_shortcode is null or p_shortcode !~ '^[A-Za-z0-9_-]{1,100}$' then
    raise exception 'A valid owner, analysis ID, and Reel shortcode are required'
      using errcode = '22023';
  end if;

  if p_status is null or p_status not in ('completed', 'failed') then
    raise exception 'Matrix engagement status must be completed or failed'
      using errcode = '22023';
  end if;

  if p_likes < 0 or p_comments < 0 or p_shares < 0 then
    raise exception 'Engagement metrics must be non-negative'
      using errcode = '22023';
  end if;

  -- Lock the owning history row so concurrent Matrix and other history writes
  -- cannot overwrite one another's reels_data array.
  select reels_data
    into v_reels
  from public.competitor_analysis_history
  where id = p_analysis_id
    and user_id = p_user_id
  for update;

  if not found then
    raise exception 'Competitor analysis not found'
      using errcode = 'P0002';
  end if;

  select count(*)::integer
    into v_match_count
  from jsonb_array_elements(coalesce(v_reels, '[]'::jsonb)) as item(reel)
  where
    coalesce(
      item.reel->>'shortcode',
      item.reel->>'reelShortcode',
      item.reel->>'reel_shortcode'
    ) = p_shortcode
    or exists (
      select 1
      from unnest(array[
        item.reel->>'reelUrl',
        item.reel->>'reel_url',
        item.reel->>'url',
        item.reel->>'permalink'
      ]) as candidate(url)
      where candidate.url ~ (
        '/(reel|reels|p)/' || p_shortcode || '(/|[?]|$)'
      )
    );

  if v_match_count = 0 then
    raise exception 'Reel shortcode % was not found in this analysis', p_shortcode
      using errcode = 'P0002';
  end if;

  v_patch := jsonb_strip_nulls(jsonb_build_object(
    'likes', p_likes,
    'comments', p_comments,
    'shares', p_shares,
    'engagementMetricsStatus', p_status
  ));

  select jsonb_agg(
    case
      when
        coalesce(
          item.reel->>'shortcode',
          item.reel->>'reelShortcode',
          item.reel->>'reel_shortcode'
        ) = p_shortcode
        or exists (
          select 1
          from unnest(array[
            item.reel->>'reelUrl',
            item.reel->>'reel_url',
            item.reel->>'url',
            item.reel->>'permalink'
          ]) as candidate(url)
          where candidate.url ~ (
            '/(reel|reels|p)/' || p_shortcode || '(/|[?]|$)'
          )
        )
      then
        case
          when p_status = 'failed'
            then item.reel || v_patch || jsonb_build_object(
              'engagementMetricsError',
              left(coalesce(nullif(trim(p_error), ''), 'Matrix engagement extraction failed.'), 500)
            )
          else (item.reel || v_patch) - 'engagementMetricsError'
        end
      else item.reel
    end
    order by item.ordinality
  )
  into v_updated_reels
  from jsonb_array_elements(coalesce(v_reels, '[]'::jsonb))
       with ordinality as item(reel, ordinality);

  update public.competitor_analysis_history
  set reels_data = coalesce(v_updated_reels, '[]'::jsonb),
      updated_at = now()
  where id = p_analysis_id
    and user_id = p_user_id;

  return jsonb_build_object(
    'analysisId', p_analysis_id,
    'shortcode', p_shortcode,
    'updatedCount', v_match_count,
    'status', p_status
  );
end;
$function$;

revoke all on function public.reeldata_update_matrix_engagement(
  uuid, uuid, text, bigint, bigint, bigint, text, text
) from public, anon, authenticated;

grant execute on function public.reeldata_update_matrix_engagement(
  uuid, uuid, text, bigint, bigint, bigint, text, text
) to service_role;
