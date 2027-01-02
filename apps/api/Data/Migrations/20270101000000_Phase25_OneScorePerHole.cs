using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GolfFundraiserPro.Api.Data.Migrations
{
    /// <summary>
    /// One score per team and hole, and one per league member and hole, enforced
    /// by the database (TG1).
    ///
    /// WHY: two phones syncing the same new hole at the same moment stored it
    /// twice. Every later sync for that team then failed, the staff scorecard
    /// failed, and the leaderboard counted the hole twice. The API now makes
    /// such writes take turns (Data/WriteTurn.cs); these indexes are the
    /// guarantee behind it.
    ///
    /// Duplicates already stored are merged first, or the index can't be built.
    /// For a team's hole the same rule as a sync conflict applies: the first
    /// score recorded stays, and if a duplicate says something else the hole is
    /// flagged with that value proposed, for the desk to settle. A league score
    /// has no conflict flow and is simply overwritten on re-entry, so there the
    /// row written last stays.
    ///
    /// Down restores the plain indexes. It can't bring merged duplicates back.
    /// </summary>
    [DbContext(typeof(ApplicationDbContext))]
    [Migration("20270101000000_Phase25_OneScorePerHole")]
    public partial class Phase25_OneScorePerHole : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql("""
                WITH ranked AS (
                    SELECT id, gross_score, completed_at, submitted_at,
                           first_value(id)          OVER w AS keep_id,
                           first_value(gross_score) OVER w AS keep_gross
                    FROM scores
                    WINDOW w AS (PARTITION BY team_id, hole_number ORDER BY submitted_at, id)
                ), extra AS (
                    SELECT keep_id,
                           min(completed_at) AS completed_at,
                           (array_agg(gross_score ORDER BY submitted_at DESC, id DESC)
                               FILTER (WHERE gross_score <> keep_gross))[1] AS other_gross
                    FROM ranked
                    WHERE id <> keep_id
                    GROUP BY keep_id
                )
                UPDATE scores s
                SET completed_at   = COALESCE(s.completed_at, e.completed_at),
                    is_conflicted  = s.is_conflicted OR e.other_gross IS NOT NULL,
                    proposed_score = COALESCE(s.proposed_score, e.other_gross)
                FROM extra e
                WHERE s.id = e.keep_id;

                DELETE FROM scores s
                USING scores k
                WHERE k.team_id = s.team_id
                  AND k.hole_number = s.hole_number
                  AND (k.submitted_at, k.id) < (s.submitted_at, s.id);

                DELETE FROM league_scores s
                USING league_scores k
                WHERE k.round_id = s.round_id
                  AND k.member_id = s.member_id
                  AND k.hole_number = s.hole_number
                  AND k.ctid > s.ctid;
                """);

            migrationBuilder.DropIndex(name: "IX_scores_team_id_hole_number", table: "scores");
            migrationBuilder.CreateIndex(
                name: "IX_scores_team_id_hole_number",
                table: "scores",
                columns: new[] { "team_id", "hole_number" },
                unique: true);

            migrationBuilder.DropIndex(name: "IX_league_scores_round_member", table: "league_scores");
            migrationBuilder.CreateIndex(
                name: "IX_league_scores_round_member_hole",
                table: "league_scores",
                columns: new[] { "round_id", "member_id", "hole_number" },
                unique: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(name: "IX_league_scores_round_member_hole", table: "league_scores");
            migrationBuilder.CreateIndex(
                name: "IX_league_scores_round_member",
                table: "league_scores",
                columns: new[] { "round_id", "member_id" });

            migrationBuilder.DropIndex(name: "IX_scores_team_id_hole_number", table: "scores");
            migrationBuilder.CreateIndex(
                name: "IX_scores_team_id_hole_number",
                table: "scores",
                columns: new[] { "team_id", "hole_number" });
        }
    }
}
