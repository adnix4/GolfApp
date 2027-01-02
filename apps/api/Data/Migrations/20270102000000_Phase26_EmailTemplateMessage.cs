using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GolfFundraiserPro.Api.Data.Migrations
{
    /// <summary>
    /// Email templates hold a plain-text message instead of a page of HTML
    /// (D25): organizers write words, and the sender adds the logo and colors.
    ///
    /// No screen ever wrote a template, so rows are not expected. Any that exist
    /// keep their words: line breaks stay, other tags go. One per organization
    /// and email is now enforced; of duplicates, the row written last stays.
    ///
    /// Down renames the column back. It can't bring removed tags back.
    /// </summary>
    [DbContext(typeof(ApplicationDbContext))]
    [Migration("20270102000000_Phase26_EmailTemplateMessage")]
    public partial class Phase26_EmailTemplateMessage : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.RenameColumn(name: "html_body", table: "email_templates", newName: "message");

            migrationBuilder.Sql("""
                UPDATE email_templates
                SET message = btrim(regexp_replace(regexp_replace(regexp_replace(message,
                    '<br\s*/?>', E'\n', 'gi'),
                    '</(p|div|h[1-6])>', E'\n\n', 'gi'),
                    '<[^>]+>', '', 'g'), E' \n');

                DELETE FROM email_templates t
                USING email_templates k
                WHERE k.org_id = t.org_id
                  AND k.trigger_type = t.trigger_type
                  AND k.ctid > t.ctid;
                """);

            migrationBuilder.DropIndex(name: "IX_email_templates_org_id", table: "email_templates");
            migrationBuilder.CreateIndex(
                name: "IX_email_templates_org_id_trigger_type",
                table: "email_templates",
                columns: new[] { "org_id", "trigger_type" },
                unique: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(name: "IX_email_templates_org_id_trigger_type", table: "email_templates");
            migrationBuilder.CreateIndex(name: "IX_email_templates_org_id", table: "email_templates", column: "org_id");
            migrationBuilder.RenameColumn(name: "message", table: "email_templates", newName: "html_body");
        }
    }
}
