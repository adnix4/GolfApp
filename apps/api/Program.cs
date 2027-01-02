// ─────────────────────────────────────────────────────────────────────────────
// Program.cs — Golf Fundraiser Pro API Entry Point
// ─────────────────────────────────────────────────────────────────────────────
//
// WHY THIS FILE IS MINIMAL:
//   The actual service registrations live in ServiceCollectionExtensions.cs.
//   Program.cs is intentionally kept short — it should read like a table of
//   contents for the application, not a wall of configuration code.
//
// PIPELINE ORDER MATTERS:
//   ASP.NET Core middleware is executed in registration order on the way IN,
//   and reverse order on the way OUT. The order below is required:
//
//   1. ExceptionHandling — must be OUTERMOST so it catches exceptions from
//      all middleware below it (including auth, routing, controllers).
//
//   2. Swagger — only in Development; harmless to put early in the pipeline.
//
//   3. HTTPS Redirection — redirects http:// to https:// in production.
//      Skipped in Development (local Docker doesn't have TLS).
//
//   4. CORS — must be BEFORE routing and authorization. CORS preflight
//      requests (OPTIONS) must be handled before auth checks.
//
//   5. Routing — sets up endpoint routing (controllers, minimal APIs).
//
//   6. Authentication — validates JWT Bearer tokens and sets HttpContext.User.
//      Must be BEFORE Authorization (can't authorize without authenticating first)
//      AND before the rate limiter, which partitions on the caller's identity.
//
//   7. Rate limiting — resolves endpoint [EnableRateLimiting] policies, so it
//      must follow routing; keys on HttpContext.User, so it must follow
//      authentication. See the expanded note at the call site.
//
//   8. Authorization — enforces [Authorize] attributes on controllers.
//
//   9. Controllers — maps controller actions to routes.
//
// ─────────────────────────────────────────────────────────────────────────────

using GolfFundraiserPro.Api.Common.Extensions;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Features.Auth;
using GolfFundraiserPro.Api.Hubs;
using Hangfire;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;

// ── LOAD ENVIRONMENT VARIABLES ────────────────────────────────────────────────
// Must happen BEFORE WebApplication.CreateBuilder so that IConfiguration picks
// up the values. CreateBuilder snapshots environment variables at call time —
// any Environment.SetEnvironmentVariable calls made after that point are not
// visible to configuration["KEY"] lookups.
//
// In production, variables are injected by Railway/Render — no .env file.
var aspnetEnv = Environment.GetEnvironmentVariable("ASPNETCORE_ENVIRONMENT") ?? "Production";
if (string.Equals(aspnetEnv, "Development", StringComparison.OrdinalIgnoreCase))
{
    // Look for .env.local two directories up from apps/api (the monorepo root).
    var envFile = Path.Combine(Directory.GetCurrentDirectory(), "..", "..", ".env.local");
    if (File.Exists(envFile))
    {
        foreach (var line in File.ReadAllLines(envFile))
        {
            if (string.IsNullOrWhiteSpace(line) || line.StartsWith('#')) continue;
            var parts = line.Split('=', 2);
            if (parts.Length != 2) continue;
            var key = parts[0].Trim();
            // A real environment variable WINS over the file — standard dotenv
            // precedence. This used to overwrite, so a caller that launched the
            // API with its own DATABASE_URL (the e2e harness does, to reach its
            // own database) silently got .env.local's value instead.
            if (!string.IsNullOrEmpty(Environment.GetEnvironmentVariable(key))) continue;
            Environment.SetEnvironmentVariable(key, parts[1].Trim());
        }
    }
}

// QuestPDF community license (free for non-commercial / small commercial use)
QuestPDF.Settings.License = QuestPDF.Infrastructure.LicenseType.Community;

// ASP.NET only has a web root if the folder exists when the builder is made.
// Uploads are not in git, so a fresh checkout has none, and without this every
// logo or photo upload fails until someone makes it by hand.
Directory.CreateDirectory(Path.Combine("wwwroot", "uploads"));

var builder = WebApplication.CreateBuilder(args);

// ── PRODUCTION SAFETY GUARDS ──────────────────────────────────────────────────
// Fail fast on configuration that must never reach production. Checked BEFORE
// service registration so these fire first, with an actionable message.
if (!builder.Environment.IsDevelopment())
{
    // The join email-verification bypass code ("999999" in
    // appsettings.Development.json) accepts ANY join without a real emailed
    // code. In production that would let anyone mint a player session token
    // with just an event code + registered email.
    if (!string.IsNullOrWhiteSpace(builder.Configuration["JoinVerification:TestBypassCode"]))
        throw new InvalidOperationException(
            "JoinVerification:TestBypassCode is set but the environment is not Development. "
            + "The join-verification bypass must never be enabled in production — remove the "
            + "setting (or the JoinVerification__TestBypassCode environment variable).");
}

// ── ADD SERVICES ──────────────────────────────────────────────────────────────
// All service registrations delegated to the extension method.
// See Common/Extensions/ServiceCollectionExtensions.cs for detailed comments.
builder.Services.AddGolfFundraiserPro(builder.Configuration);

// Controllers — enables attribute-based routing on controller classes.
// The API uses the Minimal API style where possible, but some complex
// feature areas (Auth, Events) use controllers for their built-in model binding.
builder.Services.AddControllers()
    .AddJsonOptions(opts =>
    {
        // Serialize/deserialize enums as strings ("Scramble") instead of integers (0).
        // Required so callers can pass human-readable values in request bodies.
        opts.JsonSerializerOptions.Converters.Add(
            new System.Text.Json.Serialization.JsonStringEnumConverter());
    })
    // A rejected field answers in the API's standard error shape
    // ({ error, code: VALIDATION_ERROR, details }) so the apps can show the
    // actual reason ("Gross score must be between 1 and 12.").
    .ConfigureApiBehaviorOptions(opts =>
        opts.InvalidModelStateResponseFactory =
            GolfFundraiserPro.Api.Common.Validation.ValidationErrorResponse.Create);

// ── BUILD APP ────────────────────────────────────────────────────────────────
var app = builder.Build();

// ── DATABASE MIGRATION ────────────────────────────────────────────────────────
// Development: apply pending EF Core migrations automatically on startup, so
// running `dotnet run` after adding a migration updates the DB.
//
// Production: the API image sets GFP_MIGRATE_ON_STARTUP=true (apps/api/Dockerfile),
// so a deploy updates its own database. EF locks the migration, so two instances
// starting together are safe, except on an empty database: there one can crash and
// must be restarted, so start the first deploy with one. Set the flag to false on
// a host that migrates in its own deploy step. Then a database that is behind
// stops startup: EF selects every mapped column, so one missing column breaks
// every endpoint that loads an event.
var migrateOnStartup = app.Environment.IsDevelopment()
    || string.Equals(app.Configuration["GFP_MIGRATE_ON_STARTUP"], "true", StringComparison.OrdinalIgnoreCase);
if (migrateOnStartup)
{
    using var scope = app.Services.CreateScope();
    var db = scope.ServiceProvider.GetRequiredService<ApplicationDbContext>();

    try
    {
        // Apply any pending migrations
        await db.Database.MigrateAsync();
        app.Logger.LogInformation("Database migrations applied successfully.");

        // Verify PostGIS is enabled — catch configuration errors early at startup
        // rather than cryptically failing on the first geography column access.
        var postgisCheck = await db.Database
            .ExecuteSqlRawAsync("SELECT PostGIS_Version()");
        app.Logger.LogInformation("PostGIS verified. Database ready.");
    }
    catch (Exception) when (!app.Environment.IsDevelopment())
    {
        // Outside Development a botched schema must not serve traffic — fail fast
        // so the platform keeps the previous deployment running.
        throw;
    }
    catch (Exception ex)
    {
        app.Logger.LogError(ex,
            "Failed to apply migrations or verify PostGIS. " +
            "Ensure Docker is running: cd infra && docker compose up -d");
        // Don't crash the server — let it start so developers can see the error
        // and diagnose it. Requests will fail with DB errors until fixed.
    }
}
else
{
    using var scope = app.Services.CreateScope();
    var db = scope.ServiceProvider.GetRequiredService<ApplicationDbContext>();
    var pending = (await db.Database.GetPendingMigrationsAsync()).ToList();
    if (pending.Count > 0)
        throw new InvalidOperationException(
            $"The database is missing {pending.Count} migration(s), starting with {pending[0]}. " +
            "Set GFP_MIGRATE_ON_STARTUP=true, or apply them before starting (docs/DEPLOYMENT.md).");
}

// Seed super admin from SUPER_ADMIN_* env config in ANY environment (a fresh
// production database needs its first platform admin too). Idempotent, and a
// no-op unless both email + password are configured.
using (var seedScope = app.Services.CreateScope())
{
    try { await SeedSuperAdminAsync(seedScope.ServiceProvider); }
    catch (Exception ex) { app.Logger.LogError(ex, "Super admin seeding failed."); }
}

// ── HTTP PIPELINE CONFIGURATION ───────────────────────────────────────────────

// 0. Forwarded headers — BEFORE everything that reads the client IP or scheme
// (HTTPS redirect, rate limiter, IP-keyed security policies). Opt-in via
// TRUST_FORWARDED_HEADERS=true, which is ONLY safe behind a reverse proxy /
// platform load balancer that strips or overwrites client-supplied
// X-Forwarded-* headers (Railway, Render, nginx in front). Exposed directly
// to the internet, trusting these headers would let callers spoof their IP
// past the per-IP rate limits.
if (string.Equals(app.Configuration["TRUST_FORWARDED_HEADERS"], "true", StringComparison.OrdinalIgnoreCase))
{
    app.UseForwardedHeaders(GolfFundraiserPro.Api.Common.TrustedProxy.CreateOptions());
    app.Logger.LogInformation("Forwarded headers trusted (TRUST_FORWARDED_HEADERS=true).");
}
else if (!app.Environment.IsDevelopment())
{
    // Behind a proxy without the flag, every caller has the proxy's address and
    // shares one rate-limit bucket: ten mistyped joins would block every golfer.
    app.Logger.LogWarning(
        "TRUST_FORWARDED_HEADERS is not set. If this API runs behind a proxy or load balancer, "
        + "all clients share one rate-limit bucket until it is set to true.");
}

// 0b. Security headers, outermost so that error responses carry them too (EA8).
app.UseMiddleware<SecurityHeadersMiddleware>();

// 1. Global exception handler — before everything that can throw
app.UseMiddleware<ExceptionHandlingMiddleware>();

// 2. Swagger UI — only in Development
if (app.Environment.IsDevelopment())
{
    app.UseSwagger();
    app.UseSwaggerUI(ui =>
    {
        ui.SwaggerEndpoint("/swagger/v1/swagger.json", "Golf Fundraiser Pro API v1");
        // Put Swagger at the root in Development for easy access
        ui.RoutePrefix = "swagger";
    });

    app.Logger.LogInformation("Swagger UI available at: http://localhost:5000/swagger");
}

// 3. HSTS + HTTPS Redirection — only in Production (local Docker has no TLS).
// UseHsts answers https requests only, so behind a proxy it needs
// TRUST_FORWARDED_HEADERS=true to see the original scheme.
if (!app.Environment.IsDevelopment())
{
    app.UseHsts();
    app.UseHttpsRedirection();
}

// 4. CORS — before routing and auth
var corsPolicy = app.Environment.IsDevelopment() ? "GfpDevelopment" : "GfpProduction";
app.UseCors(corsPolicy);

// 4b. Response compression — before anything that writes response bodies.
app.UseResponseCompression();

// 5. Static files — serves wwwroot/uploads/* for uploaded logos when the
// Local storage provider is active (and for legacy local files after a switch
// to S3 — new blob uploads carry absolute URLs and never hit this middleware;
// their cache policy is set per-object at upload in S3FileStorage).
// Logo/photo uploads get versioned (unique-per-upload) filenames, so they can
// be cached aggressively — a replaced logo gets a NEW URL, never a stale hit.
// The brand-extraction "-fetched" suggestion file deliberately overwrites
// itself under a stable name, so it must revalidate on every request instead.
app.UseStaticFiles(new StaticFileOptions
{
    OnPrepareResponse = ctx =>
    {
        if (!ctx.Context.Request.Path.StartsWithSegments("/uploads")) return;
        ctx.Context.Response.Headers.CacheControl =
            ctx.File.Name.Contains("-fetched", StringComparison.OrdinalIgnoreCase)
                ? "no-cache"                                  // ETag revalidation each time
                : "public, max-age=31536000, immutable";      // unique filenames → cache forever
    },
});

// 6. Routing — must come before auth middleware
app.UseRouting();

// 6b. Authentication — validates JWT Bearer tokens, sets HttpContext.User
app.UseAuthentication();

// 6b'. Super Admin support sessions: refuse an ended session's token, and audit
// every change made with one. Needs the validated claims, so after auth.
app.UseMiddleware<SupportAuditMiddleware>();

// 6c. Rate limiting — after routing so endpoint-specific [EnableRateLimiting]
// policies resolve, and deliberately AFTER authentication so the global
// limiter can partition on the caller's validated identity.
//
// WHY AFTER AUTH: at a venue the organizer's laptop sits behind the SAME NAT as
// every golfer's phone, so it cannot be given its own IP. Keying on the subject
// of a validated JWT gives staff their own bucket instead — one that can't be
// forged (unlike the X-GFP-Device header) and that follows them across
// networks. Without this ordering HttpContext.User is empty here and every
// authenticated caller silently falls back to the shared venue-IP bucket,
// which spectator browsers can exhaust on their own.
//
// The cost: an unauthenticated flood now pays JWT signature verification before
// being limited. That is bounded by the per-IP ceiling in the limiter chain,
// which is evaluated on the very same request.
app.UseRateLimiter();

// 7. Authorization — enforces [Authorize] attributes
app.UseAuthorization();

// 8. Hangfire Dashboard — only in Development (don't expose job dashboard publicly)
if (app.Environment.IsDevelopment())
{
    app.UseHangfireDashboard("/hangfire", new DashboardOptions
    {
        // In Production, add DashboardOptions.Authorization with an auth filter
        // to prevent public access to the job dashboard.
        Authorization = []
    });
    app.Logger.LogInformation("Hangfire dashboard available at: http://localhost:5000/hangfire");
}

// 9. Register Hangfire recurring jobs.
// Resolved via DI (IRecurringJobManager), NOT the static RecurringJob API:
// the static API requires JobStorage.Current, which in Production (no
// Hangfire dashboard) is never initialized before this line runs — the app
// crashed at startup outside Development.
using (var jobScope = app.Services.CreateScope())
{
    var recurring = jobScope.ServiceProvider.GetRequiredService<IRecurringJobManager>();

    recurring.AddOrUpdate<GolfFundraiserPro.Api.Features.Auction.AuctionCloseJob>(
        "auction-close",
        job => job.RunAsync(),
        "*/10 * * * * *"); // every 10 seconds (Hangfire Cron seconds expression)

    // Day-before "set up your scorecard" nudge. Hourly is ample for a day-wide
    // window, and every golfer who acts on it is one who does not join from the
    // first tee — see EventReminderJob for why that matters.
    recurring.AddOrUpdate<GolfFundraiserPro.Api.Features.Events.EventReminderJob>(
        "event-join-reminder",
        job => job.RunAsync(),
        "0 * * * *"); // top of every hour
}

// 9b. Map controllers to routes
app.MapControllers();

// 10. SignalR hub — clients connect and call JoinEvent(eventCode) to subscribe
app.MapHub<TournamentHub>("/hubs/tournament");

// ── HEALTH CHECK ENDPOINT ─────────────────────────────────────────────────────
// Simple endpoint for Docker health checks and Railway/Render uptime monitoring.
// Returns 200 OK with the current UTC time so it's easy to verify the API is live.
app.MapGet("/api/health", () => new
{
    status    = "healthy",
    timestamp = DateTime.UtcNow.ToString("O"),
    version   = "Phase 1.0",
    service   = "Golf Fundraiser Pro API"
})
.WithName("HealthCheck")
.WithTags("System")
.AllowAnonymous();

// ── ONE-OFF: normalise pre-existing logos ─────────────────────────────────────
// `dotnet run -- --normalize-logos` converts every stored logo that is not
// already one of our PNGs and exits. Idempotent, so re-running is harmless.
// Needed because normalisation at ingestion only covers new saves, and rows
// written earlier still hold SVG/ICO the scorer cannot draw.
if (args.Contains("--normalize-logos"))
{
    using var backfillScope = app.Services.CreateScope();
    var job    = backfillScope.ServiceProvider.GetRequiredService<GolfFundraiserPro.Api.Common.Images.LogoBackfillJob>();
    var result = await job.RunAsync();
    app.Logger.LogInformation(
        "Logo backfill: {Converted} converted, {Skipped} already PNG, {Failed} left as-is",
        result.Converted, result.Skipped, result.Failed);
    return;
}

// ── START ─────────────────────────────────────────────────────────────────────
app.Logger.LogInformation(
    "Golf Fundraiser Pro API starting on {Urls}",
    Environment.GetEnvironmentVariable("ASPNETCORE_URLS") ?? "http://localhost:5000");

await app.RunAsync();

// ── SUPER ADMIN SEED ──────────────────────────────────────────────────────────
// Creates a SuperAdmin account from SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD env vars.
// Safe to run on every startup — exits early if the account already exists.
static async Task SeedSuperAdminAsync(IServiceProvider services)
{
    var config   = services.GetRequiredService<IConfiguration>();
    var email    = config["SUPER_ADMIN_EMAIL"];
    var password = config["SUPER_ADMIN_PASSWORD"];
    var name     = config["SUPER_ADMIN_NAME"] ?? "Platform Admin";

    if (string.IsNullOrWhiteSpace(email) || string.IsNullOrWhiteSpace(password)) return;

    var userManager = services.GetRequiredService<UserManager<ApplicationUser>>();
    var roleManager = services.GetRequiredService<RoleManager<IdentityRole>>();
    var db          = services.GetRequiredService<ApplicationDbContext>();
    var logger      = services.GetRequiredService<ILoggerFactory>()
                              .CreateLogger("SuperAdminSeed");

    // Ensure SuperAdmin role exists
    if (!await roleManager.RoleExistsAsync(AuthService.RoleSuperAdmin))
        await roleManager.CreateAsync(new IdentityRole(AuthService.RoleSuperAdmin));

    // Idempotent — don't recreate if already exists
    if (await userManager.FindByEmailAsync(email) is not null) return;

    // Create a private platform org (filtered out of all super-admin queries)
    const string platformSlug = "gfp-platform-admin";
    var platformOrg = await db.Organizations.FirstOrDefaultAsync(o => o.Slug == platformSlug);
    if (platformOrg is null)
    {
        platformOrg = new Organization
        {
            Id        = Guid.NewGuid(),
            Name      = "GFP Platform Admin",
            Slug      = platformSlug,
            Is501c3   = false,
            CreatedAt = DateTime.UtcNow,
        };
        db.Organizations.Add(platformOrg);
        await db.SaveChangesAsync();
    }

    var user = new ApplicationUser
    {
        UserName       = email,
        Email          = email,
        DisplayName    = name,
        OrgId          = platformOrg.Id,
        EmailConfirmed = true,
    };

    var result = await userManager.CreateAsync(user, password);
    if (result.Succeeded)
    {
        await userManager.AddToRoleAsync(user, AuthService.RoleSuperAdmin);
        logger.LogInformation("Super admin seeded: {Email}", email);
    }
    else
    {
        logger.LogWarning("Super admin seed failed: {Errors}",
            string.Join(", ", result.Errors.Select(e => e.Description)));
    }
}
