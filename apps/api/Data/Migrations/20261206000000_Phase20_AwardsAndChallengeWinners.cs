using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GolfFundraiserPro.Api.Data.Migrations
{
    /// <summary>
    /// Adds events.awards_config and challenge_results.is_winner for the admin
    /// Scoring → Awards page.
    ///
    /// WHY awards_config is its own column: the event PATCH re-serializes
    /// events.config through EventConfigDto, which drops any key it does not
    /// know, so award settings kept inside config would be erased by the next
    /// unrelated settings save. Null means "never saved" and the catalog
    /// defaults apply.
    ///
    /// WHY is_winner: challenge_results can hold several entries for a
    /// challenge; the organizer now marks one as the winner. The filtered
    /// unique index keeps it to one per challenge.
    /// </summary>
    [DbContext(typeof(ApplicationDbContext))]
    [Migration("20261206000000_Phase20_AwardsAndChallengeWinners")]
    public partial class Phase20_AwardsAndChallengeWinners : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "awards_config",
                table: "events",
                type: "jsonb",
                nullable: true);

            migrationBuilder.AddColumn<bool>(
                name: "is_winner",
                table: "challenge_results",
                type: "boolean",
                nullable: false,
                defaultValue: false);

            migrationBuilder.CreateIndex(
                name: "IX_challenge_results_challenge_id_winner",
                table: "challenge_results",
                column: "challenge_id",
                unique: true,
                filter: "is_winner");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_challenge_results_challenge_id_winner",
                table: "challenge_results");
            migrationBuilder.DropColumn(name: "is_winner", table: "challenge_results");
            migrationBuilder.DropColumn(name: "awards_config", table: "events");
        }
    }
}
