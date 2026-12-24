using System.IdentityModel.Tokens.Jwt;
using System.Reflection;
using Xunit;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Identity.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Auth;
using GolfFundraiserPro.Api.Features.Emails;
using GolfFundraiserPro.Api.Features.SuperAdmin;
using WebAPI.Tests.Helpers;

namespace WebAPI.Tests.Services;

/// <summary>
/// The Super Admin console over a real Identity stack on InMemory EF: the
/// org directory, support sessions (an OrgAdmin token for the org being
/// helped) and login help, each of which is audited.
/// </summary>
public class SuperAdminServiceTests
{
    private const string Secret   = "test-jwt-secret-that-is-definitely-long-enough-32+";
    private const string Password = "Passw0rd!";

    private sealed class H
    {
        public ApplicationDbContext Db = null!;
        public UserManager<ApplicationUser> Users = null!;
        public TokenService Tokens = null!;
        public SuperAdminService Service = null!;
        public Guid OrgId;
        public string OwnerId = null!;
        public Guid PlatformOrgId;
        public string AdminId = null!;
    }

    private static async Task<H> Build()
    {
        var db = InMemoryDbFactory.Create(Guid.NewGuid().ToString(), ignoreTransactions: true);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["JWT_SECRET"] = Secret })
            .Build();

        var users = new UserManager<ApplicationUser>(
            new UserStore<ApplicationUser>(db), Options.Create(new IdentityOptions()), new PasswordHasher<ApplicationUser>(),
            new IUserValidator<ApplicationUser>[] { new UserValidator<ApplicationUser>() },
            new IPasswordValidator<ApplicationUser>[] { new PasswordValidator<ApplicationUser>() },
            new UpperInvariantLookupNormalizer(), new IdentityErrorDescriber(), null!,
            NullLogger<UserManager<ApplicationUser>>.Instance);
        users.RegisterTokenProvider(TokenOptions.DefaultProvider, new DataProtectorTokenProvider<ApplicationUser>(
            new EphemeralDataProtectionProvider(),
            Options.Create(new DataProtectionTokenProviderOptions { TokenLifespan = TimeSpan.FromHours(1) }),
            NullLogger<DataProtectorTokenProvider<ApplicationUser>>.Instance));

        var roles = new RoleManager<IdentityRole>(
            new RoleStore<IdentityRole>(db), new IRoleValidator<IdentityRole>[] { new RoleValidator<IdentityRole>() },
            new UpperInvariantLookupNormalizer(), new IdentityErrorDescriber(), NullLogger<RoleManager<IdentityRole>>.Instance);

        var tokens   = new TokenService(db, config, NullLogger<TokenService>.Instance);
        var auth     = new AuthService(db, users, roles, tokens, NullLogger<AuthService>.Instance);
        var email    = new EmailService(db, config, NullLogger<EmailService>.Instance);
        var env      = new NullWebHostEnvironment();
        var accounts = new AccountService(db, users, auth, tokens, email, config, env, NullLogger<AccountService>.Instance);

        var owner = await auth.RegisterAsync(new RegisterRequest
        {
            Email = "owner@example.com", Password = Password, DisplayName = "Olive Owner",
            OrgName = "Acme Boosters", OrgSlug = "acme", Is501c3 = true,
        });

        // What SeedSuperAdminAsync creates: the platform org and its SuperAdmin.
        var platform = new Organization { Id = Guid.NewGuid(), Name = "GFP Platform Admin", Slug = SuperAdminService.PlatformOrgSlug };
        db.Organizations.Add(platform);
        await db.SaveChangesAsync();
        var admin = new ApplicationUser
        {
            UserName = "admin@gfp.test", Email = "admin@gfp.test", DisplayName = "Platform Admin",
            OrgId = platform.Id, EmailConfirmed = true,
        };
        Assert.True((await users.CreateAsync(admin, Password)).Succeeded);
        await users.AddToRoleAsync(admin, AuthService.RoleSuperAdmin);

        return new H
        {
            Db = db, Users = users, Tokens = tokens,
            Service = new SuperAdminService(db, users, tokens, accounts, NullLogger<SuperAdminService>.Instance),
            OrgId = owner.Org.Id, OwnerId = owner.User.Id, PlatformOrgId = platform.Id, AdminId = admin.Id,
        };
    }

    private static void AddEvent(ApplicationDbContext db, Guid orgId, string name, string code) =>
        db.Events.Add(new Event
        {
            Id = Guid.NewGuid(), OrgId = orgId, Name = name, EventCode = code,
            Format = EventFormat.Scramble, StartType = EventStartType.Shotgun, Holes = 18,
            Status = EventStatus.Draft, ConfigJson = "{}",
        });

    // ── directory ───────────────────────────────────────────────────────────

    [Fact]
    public async Task Directory_lists_orgs_with_logins_and_their_counts_but_not_the_platform_org()
    {
        var h = await Build();
        AddEvent(h.Db, h.OrgId, "Spring Scramble", "AAAA1111");
        AddEvent(h.Db, h.OrgId, "Fall Classic", "BBBB2222");
        h.Db.Leagues.Add(new League { Id = Guid.NewGuid(), OrgId = h.OrgId, Name = "Tuesday League" });
        // An org whose users were all deleted (AspNetUsers.OrgId is SET NULL).
        h.Db.Organizations.Add(new Organization { Id = Guid.NewGuid(), Name = "Orphan", Slug = "orphan" });
        await h.Db.SaveChangesAsync();

        var orgs = await h.Service.ListOrganizationsAsync(default);

        var only = Assert.Single(orgs);
        Assert.Equal("acme", only.Slug);
        Assert.Equal(2, only.EventCount);
        Assert.Equal(1, only.LeagueCount);
        Assert.Equal(1, only.UserCount);
    }

    [Fact]
    public async Task Org_detail_has_events_leagues_with_seasons_logins_and_invites()
    {
        var h = await Build();
        AddEvent(h.Db, h.OrgId, "Spring Scramble", "AAAA1111");
        var leagueId = Guid.NewGuid();
        h.Db.Leagues.Add(new League { Id = leagueId, OrgId = h.OrgId, Name = "Tuesday League", Format = LeagueFormat.Stableford });
        h.Db.Seasons.Add(new Season { Id = Guid.NewGuid(), LeagueId = leagueId, Name = "2027", StartDate = new DateOnly(2027, 4, 6) });
        h.Db.OrgInvites.Add(new OrgInvite
        {
            Id = Guid.NewGuid(), OrgId = h.OrgId, Email = "sam@example.com", Role = "EventStaff",
            TokenHash = new string('a', 64), ExpiresAt = DateTime.UtcNow.AddDays(7),
        });
        await h.Db.SaveChangesAsync();

        var org = await h.Service.GetOrganizationAsync(h.OrgId, default);

        Assert.Equal("Spring Scramble", Assert.Single(org.Events).Name);
        var league = Assert.Single(org.Leagues);
        Assert.Equal("Stableford", league.Format);
        Assert.Equal("2027", Assert.Single(league.Seasons).Name);
        var user = Assert.Single(org.Users);
        Assert.Equal("owner@example.com", user.Email);
        Assert.Equal(AuthService.RoleOrgAdmin, user.Role);
        Assert.NotNull(user.LastActiveAt);                 // registering signs in
        Assert.Null(user.LockedOutUntil);
        Assert.Equal("sam@example.com", Assert.Single(org.Invites).Email);
    }

    [Fact]
    public async Task The_platform_org_and_unknown_orgs_cannot_be_opened()
    {
        var h = await Build();
        await Assert.ThrowsAsync<NotFoundException>(() => h.Service.GetOrganizationAsync(h.PlatformOrgId, default));
        await Assert.ThrowsAsync<NotFoundException>(() =>
            h.Service.StartSupportSessionAsync(h.AdminId, h.PlatformOrgId, null, default));
        await Assert.ThrowsAsync<NotFoundException>(() =>
            h.Service.StartSupportSessionAsync(h.AdminId, Guid.NewGuid(), null, default));
    }

    // ── support sessions ────────────────────────────────────────────────────

    [Fact]
    public async Task A_support_session_is_an_hour_long_OrgAdmin_token_for_that_org_tagged_with_the_session()
    {
        var h = await Build();

        var s = await h.Service.StartSupportSessionAsync(h.AdminId, h.OrgId, "  login trouble ", default);

        var jwt = new JwtSecurityTokenHandler().ReadJwtToken(s.AccessToken);
        Assert.Equal(AuthService.RoleOrgAdmin, jwt.Claims.Single(c => c.Type is "role" or System.Security.Claims.ClaimTypes.Role).Value);
        Assert.Equal(h.OrgId.ToString(), jwt.Claims.Single(c => c.Type == "orgId").Value);
        Assert.Equal(h.AdminId, jwt.Subject);
        Assert.Equal(s.SessionId.ToString(), jwt.Claims.Single(c => c.Type == SuperAdminService.ClaimSupportSessionId).Value);
        Assert.Equal(h.AdminId, jwt.Claims.Single(c => c.Type == SuperAdminService.ClaimSupportBy).Value);
        Assert.InRange(s.ExpiresAt - DateTime.UtcNow, TimeSpan.FromMinutes(59), TimeSpan.FromMinutes(60));
        Assert.Equal("Acme Boosters", s.OrgName);

        var row = h.Db.SupportSessions.Single();
        Assert.Equal(h.OrgId, row.OrgId);
        Assert.Equal("login trouble", row.Reason);
        Assert.Null(row.EndedAt);
        Assert.Empty(h.Db.RefreshTokens.Where(t => t.UserId == h.AdminId));   // no refresh token issued
    }

    [Fact]
    public async Task Ending_a_session_stamps_it_and_only_its_own_Super_Admin_can()
    {
        var h = await Build();
        var s = await h.Service.StartSupportSessionAsync(h.AdminId, h.OrgId, null, default);

        await Assert.ThrowsAsync<NotFoundException>(() => h.Service.EndSupportSessionAsync("someone-else", s.SessionId, default));
        await h.Service.EndSupportSessionAsync(h.AdminId, s.SessionId, default);

        Assert.NotNull(h.Db.SupportSessions.Single().EndedAt);
    }

    // ── login help ──────────────────────────────────────────────────────────

    [Fact]
    public async Task Unlock_clears_the_lockout_and_is_audited()
    {
        var h = await Build();
        var owner = await h.Users.FindByIdAsync(h.OwnerId);
        await h.Users.SetLockoutEnabledAsync(owner!, true);
        await h.Users.SetLockoutEndDateAsync(owner!, DateTimeOffset.UtcNow.AddMinutes(5));
        await h.Users.AccessFailedAsync(owner!);

        Assert.NotNull(Assert.Single((await h.Service.GetOrganizationAsync(h.OrgId, default)).Users).LockedOutUntil);
        await h.Service.UnlockUserAsync(h.AdminId, h.OrgId, h.OwnerId, default);

        var after = Assert.Single((await h.Service.GetOrganizationAsync(h.OrgId, default)).Users);
        Assert.Null(after.LockedOutUntil);
        Assert.Equal(0, after.FailedAttempts);
        var action = h.Db.SupportActions.Single();
        Assert.Equal(("unlock", h.OwnerId, h.AdminId), (action.Action, action.TargetUserId, action.SuperAdminUserId));
    }

    [Fact]
    public async Task Reset_returns_a_working_link_and_records_whether_it_was_emailed()
    {
        var h = await Build();

        var linkOnly = await h.Service.PasswordResetAsync(h.AdminId, h.OrgId, h.OwnerId, sendEmail: false, default);
        Assert.StartsWith("https://app.golffundraiser.pro/reset-password?email=owner%40example.com&token=", linkOnly.Url);
        Assert.False(linkOnly.EmailSent);

        var emailed = await h.Service.PasswordResetAsync(h.AdminId, h.OrgId, h.OwnerId, sendEmail: true, default);
        Assert.False(emailed.EmailSent);                    // no SendGrid key in tests

        // The returned link's token really resets the password.
        var token = Uri.UnescapeDataString(linkOnly.Url[(linkOnly.Url.IndexOf("token=", StringComparison.Ordinal) + 6)..]);
        var owner = await h.Users.FindByIdAsync(h.OwnerId);
        Assert.True((await h.Users.ResetPasswordAsync(owner!, token, "N3wPassw0rd!")).Succeeded);

        Assert.Equal(new[] { "reset-link", "reset-email" },
            h.Db.SupportActions.OrderBy(a => a.At).Select(a => a.Action).ToArray());
    }

    [Fact]
    public async Task Sign_out_everywhere_revokes_every_session()
    {
        var h = await Build();
        Assert.Contains(h.Db.RefreshTokens, t => t.UserId == h.OwnerId && !t.IsRevoked);

        await h.Service.SignOutEverywhereAsync(h.AdminId, h.OrgId, h.OwnerId, default);

        Assert.All(h.Db.RefreshTokens.Where(t => t.UserId == h.OwnerId), t => Assert.True(t.IsRevoked));
        Assert.Equal("sign-out", h.Db.SupportActions.Single().Action);
    }

    [Fact]
    public async Task Login_help_only_reaches_accounts_in_the_named_org()
    {
        var h = await Build();
        // The Super Admin is in the platform org, not acme.
        await Assert.ThrowsAsync<NotFoundException>(() => h.Service.UnlockUserAsync(h.AdminId, h.OrgId, h.AdminId, default));
        await Assert.ThrowsAsync<NotFoundException>(() =>
            h.Service.PasswordResetAsync(h.AdminId, h.OrgId, "no-such-user", false, default));
        Assert.Empty(h.Db.SupportActions);
    }

    [Fact]
    public void The_controller_is_Super_Admin_only()
    {
        var roles = typeof(SuperAdminController).GetCustomAttributes<AuthorizeAttribute>().Select(a => a.Roles);
        Assert.Contains("SuperAdmin", roles);
        Assert.DoesNotContain(typeof(SuperAdminController).GetMethods(),
            m => m.GetCustomAttribute<AllowAnonymousAttribute>() is not null);
    }
}
