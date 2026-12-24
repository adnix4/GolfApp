using System;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GolfFundraiserPro.Api.Data.Migrations
{
    /// <summary>
    /// Adds support_sessions and support_actions for the Super Admin console.
    ///
    /// support_sessions: one row each time the Super Admin opens an
    /// organization. The session's id rides in the short-lived OrgAdmin token
    /// it issues; SupportAuditMiddleware refuses the token once ended_at is set.
    ///
    /// support_actions: the audit trail. Every write made inside a session
    /// (method, path, status; never the body) plus the login-help actions from
    /// the console (unlock, reset link/email, sign out), which have no session.
    ///
    /// Both cascade with their organization, so deleting an org leaves nothing
    /// behind. New tables only; no existing rows are touched.
    /// </summary>
    [DbContext(typeof(ApplicationDbContext))]
    [Migration("20261224000000_Phase22_SupportSessions")]
    public partial class Phase22_SupportSessions : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "support_sessions",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    super_admin_user_id = table.Column<string>(type: "character varying(450)", maxLength: 450, nullable: false),
                    org_id = table.Column<Guid>(type: "uuid", nullable: false),
                    reason = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: true),
                    started_at = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                    expires_at = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                    ended_at = table.Column<DateTime>(type: "timestamp with time zone", nullable: true)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_support_sessions", x => x.id);
                    table.ForeignKey(
                        name: "FK_support_sessions_organizations_org_id",
                        column: x => x.org_id,
                        principalTable: "organizations",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateTable(
                name: "support_actions",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    session_id = table.Column<Guid>(type: "uuid", nullable: true),
                    super_admin_user_id = table.Column<string>(type: "character varying(450)", maxLength: 450, nullable: false),
                    org_id = table.Column<Guid>(type: "uuid", nullable: false),
                    action = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    method = table.Column<string>(type: "character varying(10)", maxLength: 10, nullable: true),
                    path = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: true),
                    status_code = table.Column<int>(type: "integer", nullable: true),
                    target_user_id = table.Column<string>(type: "character varying(450)", maxLength: 450, nullable: true),
                    at = table.Column<DateTime>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_support_actions", x => x.id);
                    table.ForeignKey(
                        name: "FK_support_actions_organizations_org_id",
                        column: x => x.org_id,
                        principalTable: "organizations",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                    table.ForeignKey(
                        name: "FK_support_actions_support_sessions_session_id",
                        column: x => x.session_id,
                        principalTable: "support_sessions",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateIndex(
                name: "IX_support_actions_org_id_at",
                table: "support_actions",
                columns: new[] { "org_id", "at" });

            migrationBuilder.CreateIndex(
                name: "IX_support_actions_session_id",
                table: "support_actions",
                column: "session_id");

            migrationBuilder.CreateIndex(
                name: "IX_support_sessions_org_id",
                table: "support_sessions",
                column: "org_id");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "support_actions");

            migrationBuilder.DropTable(
                name: "support_sessions");
        }
    }
}
