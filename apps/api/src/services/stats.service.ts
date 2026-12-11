import {
  LeaderboardResponseSchema,
  UserStatsSchema,
  type AuthUser,
  type LeaderboardQuery,
  type LeaderboardResponse,
  type UserStats,
} from '@jeelab/shared';
import type { SqlQueryable } from '../db/pool.js';

interface UserStatsRow {
  user_id: string;
  display_name: string | null;
  total_solved: number | string;
  correct_count: number | string;
  xp: number | string;
  accuracy_pct: number | string;
  global_rank: number | string;
}

function mapUserStatsRow(row: UserStatsRow): UserStats {
  return UserStatsSchema.parse({
    user_id: row.user_id,
    display_name: row.display_name ?? null,
    total_solved: Number(row.total_solved),
    correct_count: Number(row.correct_count),
    xp: Number(row.xp),
    accuracy_pct: Number(row.accuracy_pct),
    global_rank: Number(row.global_rank),
  });
}

/**
 * Reads student XP, accuracy, solved counts, and global ranking strictly from
 * the `public.user_stats` materialized view (never aggregating `student_answers`
 * inline on request paths).
 */
export class StatsService {
  private readonly db: SqlQueryable;

  constructor(db: SqlQueryable) {
    this.db = db;
  }

  async getUserStats(
    user: Pick<AuthUser, 'id' | 'display_name'>,
  ): Promise<UserStats> {
    const res = await this.db.query<UserStatsRow>(
      `SELECT
         user_id,
         display_name,
         total_solved,
         correct_count,
         xp::double precision AS xp,
         accuracy_pct::double precision AS accuracy_pct,
         global_rank
       FROM public.user_stats
       WHERE user_id = $1
       LIMIT 1`,
      [user.id],
    );

    const row = res.rows[0];
    if (row) {
      return mapUserStatsRow(row);
    }

    // User signed up after the most recent concurrent materialized-view refresh:
    // compute rank strictly from `public.user_stats` without querying `student_answers`.
    const rankRes = await this.db.query<{ fallback_rank: number | string }>(
      `SELECT
         COALESCE(
           (SELECT MIN(global_rank) FROM public.user_stats WHERE xp = 0 AND accuracy_pct = 0),
           COALESCE((SELECT MAX(global_rank) FROM public.user_stats), 0) + 1
         )::integer AS fallback_rank`,
    );
    const fallbackRank = Math.max(1, Number(rankRes.rows[0]?.fallback_rank ?? 1));

    return UserStatsSchema.parse({
      user_id: user.id,
      display_name: user.display_name,
      total_solved: 0,
      correct_count: 0,
      xp: 0,
      accuracy_pct: 0,
      global_rank: fallbackRank,
    });
  }

  async getLeaderboard(query: LeaderboardQuery): Promise<LeaderboardResponse> {
    const res = await this.db.query<UserStatsRow>(
      `SELECT
         user_id,
         display_name,
         total_solved,
         correct_count,
         xp::double precision AS xp,
         accuracy_pct::double precision AS accuracy_pct,
         global_rank
       FROM public.user_stats
       ORDER BY global_rank ASC, xp DESC, accuracy_pct DESC, display_name ASC NULLS LAST, user_id ASC
       LIMIT $1`,
      [query.limit],
    );

    return LeaderboardResponseSchema.parse({
      entries: res.rows.map(mapUserStatsRow),
    });
  }
}
