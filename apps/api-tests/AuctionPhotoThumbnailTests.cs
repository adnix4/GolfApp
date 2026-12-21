using Xunit;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Configuration;
using SixLabors.ImageSharp;
using SixLabors.ImageSharp.PixelFormats;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Auction;
using GolfFundraiserPro.Api.Features.Emails;
using GolfFundraiserPro.Api.Features.Notifications;
using GolfFundraiserPro.Api.Features.Payments;
using WebAPI.Tests.Helpers;

namespace WebAPI.Tests;

/// <summary>
/// U7f: a lot photo upload also stores a small WebP copy for the scoreboard
/// ticker, and the item reports it index for index with its photos. Photos
/// without one (older uploads, pasted URLs) report null so the client falls
/// back to the full image.
/// </summary>
public class AuctionPhotoThumbnailTests
{
    private static (AuctionService svc, ApplicationDbContext db, FakeFileStorage storage) Build()
    {
        var db = InMemoryDbFactory.Create();
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["JWT_SECRET"] = "test-secret" })
            .Build();
        var storage  = new FakeFileStorage();
        var payments = new PaymentsService(db, config, NullLogger<PaymentsService>.Instance);
        var email    = new EmailService(db, config, NullLogger<EmailService>.Instance);
        var push     = new PushNotificationService(new NullHttpClientFactory(), NullLogger<PushNotificationService>.Instance);
        var svc      = new AuctionService(db, new NullRealTimeService(), payments, email, push,
                                          storage, NullLogger<AuctionService>.Instance);
        return (svc, db, storage);
    }

    private static async Task<(Guid orgId, Guid eventId, AuctionItem item)> Seed(
        ApplicationDbContext db, string photoUrlsJson = "[]")
    {
        var orgId   = Guid.NewGuid();
        var eventId = Guid.NewGuid();
        db.Organizations.Add(new Organization { Id = orgId, Name = "Org", Slug = "org" });
        db.Events.Add(new Event
        {
            Id = eventId, OrgId = orgId, Name = "Gala", EventCode = "THUMBS01",
            Format = EventFormat.Scramble, StartType = EventStartType.Shotgun,
            Holes = 18, Status = EventStatus.Active, ConfigJson = "{}",
        });
        var item = new AuctionItem
        {
            Id = Guid.NewGuid(), EventId = eventId, Title = "Signed Flag", Description = "",
            PhotoUrlsJson = photoUrlsJson, AuctionType = AuctionType.Silent, Status = AuctionItemStatus.Open,
            StartingBidCents = 1000, BidIncrementCents = 500, CurrentHighBidCents = 0,
            MaxExtensionMin = 10, FairMarketValueCents = 1000, CreatedAt = DateTime.UtcNow,
        };
        db.AuctionItems.Add(item);
        await db.SaveChangesAsync();
        return (orgId, eventId, item);
    }

    private static IFormFile Photo(int width = 1600, int height = 1200)
    {
        using var img = new Image<Rgba32>(width, height, new Rgba32(40, 120, 60, 255));
        var ms = new MemoryStream();
        img.SaveAsJpeg(ms);
        ms.Position = 0;
        return new FormFile(ms, 0, ms.Length, "file", "photo.jpg")
        {
            Headers     = new HeaderDictionary(),
            ContentType = "image/jpeg",
        };
    }

    [Fact]
    public async Task Upload_stores_a_webp_thumbnail_and_reports_it_beside_the_photo()
    {
        var (svc, db, storage) = Build();
        var (orgId, eventId, item) = await Seed(db);

        var result = await svc.UploadItemPhotoAsync(orgId, eventId, item.Id, Photo(), CancellationToken.None);

        var photo = Assert.Single(result.PhotoUrls);
        var thumb = Assert.Single(result.PhotoThumbnailUrls);
        Assert.EndsWith(".png", photo);
        Assert.NotNull(thumb);
        Assert.EndsWith("-thumb.webp", thumb);
        Assert.Equal(photo[..^".png".Length] + "-thumb.webp", thumb);
        Assert.Equal(new[] { photo, thumb }, storage.SavedUrls);
    }

    [Fact]
    public async Task A_photo_without_a_thumbnail_reports_null_so_the_client_falls_back()
    {
        var (svc, db, _) = Build();
        var (orgId, eventId, item) = await Seed(db, """["https://cdn.example/pasted.jpg"]""");

        var result = await svc.UploadItemPhotoAsync(orgId, eventId, item.Id, Photo(), CancellationToken.None);

        Assert.Equal(2, result.PhotoUrls.Count);
        Assert.Null(result.PhotoThumbnailUrls[0]);
        Assert.NotNull(result.PhotoThumbnailUrls[1]);
    }

    [Fact]
    public async Task Removing_a_photo_drops_its_thumbnail_and_reordering_keeps_the_pairs()
    {
        var (svc, db, _) = Build();
        var (orgId, eventId, item) = await Seed(db);
        await svc.UploadItemPhotoAsync(orgId, eventId, item.Id, Photo(), CancellationToken.None);
        var two = await svc.UploadItemPhotoAsync(orgId, eventId, item.Id, Photo(800, 800), CancellationToken.None);
        var (first, second) = (two.PhotoUrls[0], two.PhotoUrls[1]);
        var secondThumb = two.PhotoThumbnailUrls[1];

        // Reorder: each photo keeps its own thumbnail.
        var reordered = await svc.UpdateItemAsync(orgId, eventId, item.Id,
            new UpdateAuctionItemRequest { PhotoUrls = [second, first] }, CancellationToken.None);
        Assert.Equal(secondThumb, reordered.PhotoThumbnailUrls[0]);

        // Remove the first upload: its entry leaves the stored map.
        await svc.UpdateItemAsync(orgId, eventId, item.Id,
            new UpdateAuctionItemRequest { PhotoUrls = [second] }, CancellationToken.None);
        var stored = await db.AuctionItems.FindAsync(item.Id);
        Assert.DoesNotContain(first, stored!.PhotoThumbnailsJson);
        Assert.Contains(second, stored.PhotoThumbnailsJson);
    }
}
