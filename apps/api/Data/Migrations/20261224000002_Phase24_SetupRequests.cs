using System;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GolfFundraiserPro.Api.Data.Migrations
{
    /// <summary>
    /// Adds setup_requests: the paid "Have GFP set this up" service, where an
    /// organization pays the GFP team to set up an event or a league
    /// (Features/SetupRequests). Cascades with the org; the linked event or
    /// league is set null if deleted, so a paid request keeps its history.
    /// New table only.
    /// </summary>
    [DbContext(typeof(ApplicationDbContext))]
    [Migration("20261224000002_Phase24_SetupRequests")]
    public partial class Phase24_SetupRequests : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "setup_requests",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    org_id = table.Column<Guid>(type: "uuid", nullable: false),
                    kind = table.Column<string>(type: "character varying(16)", maxLength: 16, nullable: false),
                    status = table.Column<string>(type: "character varying(20)", maxLength: 20, nullable: false),
                    requested_by_user_id = table.Column<string>(type: "character varying(450)", maxLength: 450, nullable: true),
                    contact_name = table.Column<string>(type: "character varying(200)", maxLength: 200, nullable: false),
                    contact_email = table.Column<string>(type: "character varying(256)", maxLength: 256, nullable: false),
                    contact_phone = table.Column<string>(type: "character varying(40)", maxLength: 40, nullable: true),
                    details = table.Column<string>(type: "jsonb", nullable: false),
                    price_cents = table.Column<int>(type: "integer", nullable: false),
                    paid_via = table.Column<string>(type: "character varying(16)", maxLength: 16, nullable: true),
                    stripe_payment_intent_id = table.Column<string>(type: "character varying(255)", maxLength: 255, nullable: true),
                    event_id = table.Column<Guid>(type: "uuid", nullable: true),
                    league_id = table.Column<Guid>(type: "uuid", nullable: true),
                    admin_notes = table.Column<string>(type: "character varying(2000)", maxLength: 2000, nullable: true),
                    created_at = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                    paid_at = table.Column<DateTime>(type: "timestamp with time zone", nullable: true),
                    started_at = table.Column<DateTime>(type: "timestamp with time zone", nullable: true),
                    completed_at = table.Column<DateTime>(type: "timestamp with time zone", nullable: true),
                    cancelled_at = table.Column<DateTime>(type: "timestamp with time zone", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_setup_requests", x => x.id);
                    table.ForeignKey(
                        name: "FK_setup_requests_events_event_id",
                        column: x => x.event_id,
                        principalTable: "events",
                        principalColumn: "id",
                        onDelete: ReferentialAction.SetNull);
                    table.ForeignKey(
                        name: "FK_setup_requests_leagues_league_id",
                        column: x => x.league_id,
                        principalTable: "leagues",
                        principalColumn: "id",
                        onDelete: ReferentialAction.SetNull);
                    table.ForeignKey(
                        name: "FK_setup_requests_organizations_org_id",
                        column: x => x.org_id,
                        principalTable: "organizations",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateIndex(
                name: "IX_setup_requests_event_id",
                table: "setup_requests",
                column: "event_id");

            migrationBuilder.CreateIndex(
                name: "IX_setup_requests_league_id",
                table: "setup_requests",
                column: "league_id");

            migrationBuilder.CreateIndex(
                name: "IX_setup_requests_org_id_created_at",
                table: "setup_requests",
                columns: new[] { "org_id", "created_at" });

            migrationBuilder.CreateIndex(
                name: "IX_setup_requests_status",
                table: "setup_requests",
                column: "status");

            migrationBuilder.CreateIndex(
                name: "IX_setup_requests_stripe_payment_intent_id",
                table: "setup_requests",
                column: "stripe_payment_intent_id");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "setup_requests");
        }
    }
}
