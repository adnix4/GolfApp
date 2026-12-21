using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace GolfFundraiserPro.Api.Data.Migrations
{
    /// <summary>
    /// Adds auction_items.photo_thumbnails — a JSONB object mapping each
    /// uploaded photo's URL to a small WebP copy (U7f).
    ///
    /// WHY: the scoreboard ticker shows a lot photo at 64x44 but was loading
    /// the stored PNG, up to 2048px on its long edge. Uploads now also store a
    /// 320px WebP and record it here. Existing photos have no entry and keep
    /// showing the full image.
    ///
    /// Not null with an empty-object default, so existing rows need no backfill.
    /// </summary>
    [DbContext(typeof(ApplicationDbContext))]
    [Migration("20261221000000_Phase21_AuctionPhotoThumbnails")]
    public partial class Phase21_AuctionPhotoThumbnails : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "photo_thumbnails",
                table: "auction_items",
                type: "jsonb",
                nullable: false,
                defaultValueSql: "'{}'::jsonb");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(name: "photo_thumbnails", table: "auction_items");
        }
    }
}
