using System.Security.Claims;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Features.Auth;

namespace GolfFundraiserPro.Api.Features.SuperAdmin;

/// <summary>
/// The Super Admin console: the directory of organizations (with their events
/// and leagues), support sessions that let the Super Admin work inside an org
/// with the normal organizer screens, and login help for organizer accounts.
/// Every change the Super Admin makes is written to support_actions.
/// </summary>
public class SuperAdminService
{
    /// <summary>The Super Admin's own home org; never listed or opened.</summary>
    public const string PlatformOrgSlug = "gfp-platform-admin";

    /// <summary>How long a support session's token lives. There is no refresh.</summary>
    public static readonly TimeSpan SupportSessionLifetime = TimeSpan.FromMinutes(60);

    public const string ClaimSupportSessionId = "supportSessionId";
    public const string ClaimSupportBy        = "supportBy";

    private const int RecentActionCount = 20;

    private readonly ApplicationDbContext         _db;
    private readonly UserManager<ApplicationUser> _users;
    private readonly TokenService                 _tokens;
    private readonly AccountService               _accounts;
    private readonly ILogger<SuperAdminService>   _log;

    public SuperAdminService(
        ApplicationDbContext db, UserManager<ApplicationUser> users, TokenService tokens,
        AccountService accounts, ILogger<SuperAdminService> log)
    {
        _db = db; _users = users; _tokens = tokens; _accounts = accounts; _log = log;
    }

    // ── DIRECTORY ─────────────────────────────────────────────────────────────

    /// <summary>
    /// Organizations that have at least one organizer login, by name. Orgs left
    /// with no users (their accounts were deleted) are noise here and are skipped.
    /// </summary>
    public async Task<List<OrgAdminDto>> ListOrganizationsAsync(CancellationToken ct)
    {
        var orgs = await _db.Organizations
            .Where(o => o.Slug != PlatformOrgSlug)
            .Select(o => new OrgAdminDto
            {
                Id          = o.Id,
                Name        = o.Name,
                Slug        = o.Slug,
                Is501c3     = o.Is501c3,
                EventCount  = o.Events.Count,
                LeagueCount = _db.Leagues.Count(l => l.OrgId == o.Id),
                UserCount   = _db.Users.Count(u => u.OrgId == o.Id),
                CreatedAt   = o.CreatedAt,
            })
            .Where(o => o.UserCount > 0)
            .OrderBy(o => o.Name)
            .ToListAsync(ct);
        return orgs;
    }

    public async Task<OrgDetailDto> GetOrganizationAsync(Guid orgId, CancellationToken ct)
    {
        var org = await FindHelpableOrgAsync(orgId, ct);

        var events = await _db.Events.AsNoTracking()
            .Where(e => e.OrgId == orgId)
            .OrderByDescending(e => e.StartAt)
            .Select(e => new OrgEventItem
            {
                Id = e.Id, Name = e.Name, EventCode = e.EventCode, Status = e.Status.ToString(),
                StartAt = e.StartAt, TeamCount = e.Teams.Count,
            })
            .ToListAsync(ct);

        var leagues = await _db.Leagues.AsNoTracking()
            .Where(l => l.OrgId == orgId)
            .OrderBy(l => l.Name)
            .Select(l => new OrgLeagueItem
            {
                Id = l.Id, Name = l.Name, Format = l.Format.ToString(),
                Seasons = l.Seasons.OrderByDescending(s => s.StartDate)
                    .Select(s => new OrgSeasonItem { Id = s.Id, Name = s.Name, Status = s.Status, StartDate = s.StartDate })
                    .ToList(),
            })
            .ToListAsync(ct);

        var users   = await ListUsersAsync(orgId, ct);
        var now     = DateTime.UtcNow;
        var invites = await _db.OrgInvites.AsNoTracking()
            .Where(i => i.OrgId == orgId && i.AcceptedAt == null && i.RevokedAt == null && i.ExpiresAt > now)
            .OrderByDescending(i => i.CreatedAt)
            .Select(i => new OrgInviteItem { Id = i.Id, Email = i.Email, Role = i.Role, CreatedAt = i.CreatedAt, ExpiresAt = i.ExpiresAt })
            .ToListAsync(ct);

        var emailById = users.ToDictionary(u => u.Id, u => u.Email);
        var actions = (await _db.SupportActions.AsNoTracking()
                .Where(a => a.OrgId == orgId)
                .OrderByDescending(a => a.At)
                .Take(RecentActionCount)
                .ToListAsync(ct))
            .Select(a => new SupportActionItem
            {
                Action = a.Action, Method = a.Method, Path = a.Path, StatusCode = a.StatusCode, At = a.At,
                TargetEmail = a.TargetUserId is null ? null : emailById.GetValueOrDefault(a.TargetUserId),
            })
            .ToList();

        return new OrgDetailDto
        {
            Id = org.Id, Name = org.Name, Slug = org.Slug,
            Events = events, Leagues = leagues, Users = users, Invites = invites, RecentActions = actions,
        };
    }

    private async Task<List<OrgUserItem>> ListUsersAsync(Guid orgId, CancellationToken ct)
    {
        var users = await _db.Users.AsNoTracking()
            .Where(u => u.OrgId == orgId)
            .Select(u => new
            {
                u.Id, u.Email, u.DisplayName, u.EmailConfirmed, u.LockoutEnd, u.AccessFailedCount,
                Role = _db.UserRoles.Where(ur => ur.UserId == u.Id)
                    .Join(_db.Roles, ur => ur.RoleId, r => r.Id, (ur, r) => r.Name)
                    .FirstOrDefault(),
                LastActiveAt = _db.RefreshTokens.Where(t => t.UserId == u.Id)
                    .Max(t => (DateTime?)t.CreatedAt),
            })
            .OrderBy(u => u.Email)
            .ToListAsync(ct);

        var now = DateTimeOffset.UtcNow;
        return users.Select(u => new OrgUserItem
        {
            Id = u.Id, Email = u.Email ?? string.Empty, DisplayName = u.DisplayName,
            Role = u.Role ?? AuthService.RoleOrgAdmin, EmailConfirmed = u.EmailConfirmed,
            LockedOutUntil = u.LockoutEnd is { } end && end > now ? end : null,
            FailedAttempts = u.AccessFailedCount, LastActiveAt = u.LastActiveAt,
        }).ToList();
    }

    // ── SUPPORT SESSIONS ──────────────────────────────────────────────────────

    /// <summary>
    /// Opens an org for the Super Admin: records the session and returns a
    /// short-lived OrgAdmin token for that org, tagged with the session id.
    /// </summary>
    public async Task<SupportSessionResponse> StartSupportSessionAsync(
        string superAdminUserId, Guid orgId, string? reason, CancellationToken ct)
    {
        var org   = await FindHelpableOrgAsync(orgId, ct);
        var admin = await _users.FindByIdAsync(superAdminUserId)
                    ?? throw new ForbiddenException("Your Super Admin account was not found.");

        var session = new SupportSession
        {
            Id               = Guid.NewGuid(),
            SuperAdminUserId = admin.Id,
            OrgId            = org.Id,
            Reason           = string.IsNullOrWhiteSpace(reason) ? null : reason.Trim(),
            StartedAt        = DateTime.UtcNow,
        };

        var (token, expiresAt) = _tokens.GenerateAccessToken(
            admin, AuthService.RoleOrgAdmin, org.Id, SupportSessionLifetime,
            new[]
            {
                new Claim(ClaimSupportSessionId, session.Id.ToString()),
                new Claim(ClaimSupportBy,        admin.Id),
            });
        session.ExpiresAt = expiresAt;

        _db.SupportSessions.Add(session);
        await _db.SaveChangesAsync(ct);
        _log.LogInformation("Super Admin {UserId} opened org {OrgId} (session {SessionId})", admin.Id, org.Id, session.Id);

        return new SupportSessionResponse
        {
            SessionId = session.Id, OrgId = org.Id, OrgName = org.Name,
            AccessToken = token, ExpiresAt = expiresAt,
        };
    }

    /// <summary>Ends a session. Its token stops working at once (SupportAuditMiddleware).</summary>
    public async Task EndSupportSessionAsync(string superAdminUserId, Guid sessionId, CancellationToken ct)
    {
        var session = await _db.SupportSessions
            .FirstOrDefaultAsync(s => s.Id == sessionId && s.SuperAdminUserId == superAdminUserId, ct)
            ?? throw new NotFoundException("Support session", sessionId);
        if (session.EndedAt is null)
        {
            session.EndedAt = DateTime.UtcNow;
            await _db.SaveChangesAsync(ct);
        }
    }

    // ── LOGIN HELP ────────────────────────────────────────────────────────────

    /// <summary>Clears a lockout and the failed-sign-in count.</summary>
    public async Task UnlockUserAsync(string superAdminUserId, Guid orgId, string userId, CancellationToken ct)
    {
        var user = await FindOrgUserAsync(orgId, userId, ct);
        await _users.SetLockoutEndDateAsync(user, null);
        await _users.ResetAccessFailedCountAsync(user);
        await RecordAsync(superAdminUserId, orgId, "unlock", user.Id, ct);
    }

    /// <summary>
    /// A fresh reset link for the account, emailed when <paramref name="sendEmail"/>
    /// is set. The link is always returned so it can be read to an organizer
    /// whose email isn't arriving.
    /// </summary>
    public async Task<ResetLinkResponse> PasswordResetAsync(
        string superAdminUserId, Guid orgId, string userId, bool sendEmail, CancellationToken ct)
    {
        var user = await FindOrgUserAsync(orgId, userId, ct);
        var url  = await _accounts.CreateResetLinkAsync(user);
        var sent = sendEmail && await _accounts.SendResetEmailAsync(user, url, ct);
        await RecordAsync(superAdminUserId, orgId, sendEmail ? "reset-email" : "reset-link", user.Id, ct);
        return new ResetLinkResponse { Url = url, EmailSent = sent };
    }

    /// <summary>Revokes every refresh token: the account is signed out on every device.</summary>
    public async Task SignOutEverywhereAsync(string superAdminUserId, Guid orgId, string userId, CancellationToken ct)
    {
        var user = await FindOrgUserAsync(orgId, userId, ct);
        await _tokens.RevokeAllUserTokensAsync(user.Id, ct);
        await RecordAsync(superAdminUserId, orgId, "sign-out", user.Id, ct);
    }

    // ── HELPERS ───────────────────────────────────────────────────────────────

    private async Task<Organization> FindHelpableOrgAsync(Guid orgId, CancellationToken ct)
    {
        var org = await _db.Organizations.AsNoTracking().FirstOrDefaultAsync(o => o.Id == orgId, ct);
        if (org is null || org.Slug == PlatformOrgSlug)
            throw new NotFoundException("Organization", orgId);
        return org;
    }

    private async Task<ApplicationUser> FindOrgUserAsync(Guid orgId, string userId, CancellationToken ct)
    {
        await FindHelpableOrgAsync(orgId, ct);
        var user = await _users.FindByIdAsync(userId);
        if (user is null || user.OrgId != orgId)
            throw new NotFoundException("That login was not found in this organization.");
        return user;
    }

    private async Task RecordAsync(string superAdminUserId, Guid orgId, string action, string targetUserId, CancellationToken ct)
    {
        _db.SupportActions.Add(new SupportAction
        {
            Id = Guid.NewGuid(), SuperAdminUserId = superAdminUserId, OrgId = orgId,
            Action = action, TargetUserId = targetUserId, At = DateTime.UtcNow,
        });
        await _db.SaveChangesAsync(ct);
        _log.LogInformation("Super Admin {UserId}: {Action} on user {Target} in org {OrgId}",
            superAdminUserId, action, targetUserId, orgId);
    }
}
