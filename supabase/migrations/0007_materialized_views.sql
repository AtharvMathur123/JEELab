-- Phase 1, Task 1.7: user_stats Materialized View & Concurrent Refresh Helper

CREATE MATERIALIZED VIEW public.user_stats AS
WITH per_user AS (
  SELECT
    u.id AS user_id,
    u.display_name,
    COUNT(sa.id)::integer AS total_solved,
    COUNT(sa.id) FILTER (WHERE sa.is_correct)::integer AS correct_count,
    -- Floor net JEE Advanced marks at 0 for gamified XP while preserving fractional/partial marks
    GREATEST(COALESCE(SUM(sa.marks_awarded), 0), 0)::numeric(10,2) AS xp,
    CASE
      WHEN COUNT(sa.id) = 0 THEN 0.00::numeric(5,2)
      ELSE ROUND(
        (COUNT(sa.id) FILTER (WHERE sa.is_correct))::numeric * 100.0 / COUNT(sa.id),
        2
      )::numeric(5,2)
    END AS accuracy_pct
  FROM public.app_users u
  LEFT JOIN public.student_answers sa
    ON sa.user_id = u.id
  GROUP BY u.id, u.display_name
)
SELECT
  per_user.user_id,
  per_user.display_name,
  per_user.total_solved,
  per_user.correct_count,
  per_user.xp,
  per_user.accuracy_pct,
  DENSE_RANK() OVER (ORDER BY per_user.xp DESC, per_user.accuracy_pct DESC)::integer AS global_rank
FROM per_user
WITH DATA;

-- Unique index required for REFRESH MATERIALIZED VIEW CONCURRENTLY
CREATE UNIQUE INDEX idx_user_stats_user_id
  ON public.user_stats (user_id);

CREATE INDEX idx_user_stats_leaderboard
  ON public.user_stats (global_rank ASC, xp DESC, accuracy_pct DESC);

CREATE OR REPLACE FUNCTION public.refresh_user_stats()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  REFRESH MATERIALIZED VIEW CONCURRENTLY public.user_stats;
END;
$$;
