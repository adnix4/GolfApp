using System.ComponentModel.DataAnnotations;

namespace GolfFundraiserPro.Api.Features.SuperAdmin;

public record OrgAdminDto
{
    public Guid     Id          { get; init; }
    public string   Name        { get; init; } = string.Empty;
    public string   Slug        { get; init; } = string.Empty;
    public bool     Is501c3     { get; init; }
    public int      EventCount  { get; init; }
    public int      LeagueCount { get; init; }
    /// <summary>Organizer logins (OrgAdmin + EventStaff) in the org.</summary>
    public int      UserCount   { get; init; }
    public DateTime CreatedAt   { get; init; }
}

public record AllEventDto
{
    public Guid    Id        { get; init; }
    public string  Name      { get; init; } = string.Empty;
    public string  Status    { get; init; } = string.Empty;
    public string  EventCode { get; init; } = string.Empty;
    public Guid    OrgId     { get; init; }
    public string  OrgName   { get; init; } = string.Empty;
    public string  OrgSlug   { get; init; } = string.Empty;
    public int     TeamCount { get; init; }
    public DateTime? StartAt { get; init; }
}

// ── ORG DETAIL (the expanded row in the Super Admin directory) ───────────────

public record OrgDetailDto
{
    public Guid   Id   { get; init; }
    public string Name { get; init; } = string.Empty;
    public string Slug { get; init; } = string.Empty;
    public List<OrgEventItem>     Events        { get; init; } = new();
    public List<OrgLeagueItem>    Leagues       { get; init; } = new();
    public List<OrgUserItem>      Users         { get; init; } = new();
    public List<OrgInviteItem>    Invites       { get; init; } = new();
    /// <summary>The most recent Super Admin actions in this org, newest first.</summary>
    public List<SupportActionItem> RecentActions { get; init; } = new();
}

public record OrgEventItem
{
    public Guid      Id        { get; init; }
    public string    Name      { get; init; } = string.Empty;
    public string    EventCode { get; init; } = string.Empty;
    public string    Status    { get; init; } = string.Empty;
    public DateTime? StartAt   { get; init; }
    public int       TeamCount { get; init; }
}

public record OrgLeagueItem
{
    public Guid   Id     { get; init; }
    public string Name   { get; init; } = string.Empty;
    public string Format { get; init; } = string.Empty;
    public List<OrgSeasonItem> Seasons { get; init; } = new();
}

public record OrgSeasonItem
{
    public Guid     Id        { get; init; }
    public string   Name      { get; init; } = string.Empty;
    public string   Status    { get; init; } = string.Empty;
    public DateOnly StartDate { get; init; }
}

public record OrgUserItem
{
    public string          Id             { get; init; } = string.Empty;
    public string          Email          { get; init; } = string.Empty;
    public string          DisplayName    { get; init; } = string.Empty;
    public string          Role           { get; init; } = string.Empty;
    public bool            EmailConfirmed { get; init; }
    /// <summary>Set while the account is locked out (5 failed sign-ins).</summary>
    public DateTimeOffset? LockedOutUntil { get; init; }
    public int             FailedAttempts { get; init; }
    /// <summary>Newest sign-in or session refresh; null if never signed in.</summary>
    public DateTime?       LastActiveAt   { get; init; }
}

public record OrgInviteItem
{
    public Guid     Id        { get; init; }
    public string   Email     { get; init; } = string.Empty;
    public string   Role      { get; init; } = string.Empty;
    public DateTime CreatedAt { get; init; }
    public DateTime ExpiresAt { get; init; }
}

public record SupportActionItem
{
    public string    Action       { get; init; } = string.Empty;
    public string?   Method       { get; init; }
    public string?   Path         { get; init; }
    public int?      StatusCode   { get; init; }
    public string?   TargetEmail  { get; init; }
    public DateTime  At           { get; init; }
}

// ── SUPPORT SESSIONS ─────────────────────────────────────────────────────────

public record StartSupportSessionRequest
{
    /// <summary>Optional: why the org is being opened ("login trouble", "event setup").</summary>
    [MaxLength(500)]
    public string? Reason { get; init; }
}

public record SupportSessionResponse
{
    public Guid     SessionId   { get; init; }
    public Guid     OrgId       { get; init; }
    public string   OrgName     { get; init; } = string.Empty;
    /// <summary>An OrgAdmin access token for the org. No refresh token: it simply expires.</summary>
    public string   AccessToken { get; init; } = string.Empty;
    public DateTime ExpiresAt   { get; init; }
}

// ── LOGIN HELP ───────────────────────────────────────────────────────────────

/// <summary>Named apart from Auth's ResetPasswordRequest: swagger schema ids are short type names.</summary>
public record SuperAdminPasswordResetRequest
{
    /// <summary>Also email the link to the account (false: just return it).</summary>
    public bool SendEmail { get; init; }
}

public record ResetLinkResponse
{
    /// <summary>The /reset-password link (1 hour, single use) — to read to the organizer.</summary>
    public string Url       { get; init; } = string.Empty;
    /// <summary>Whether the reset email also went out.</summary>
    public bool   EmailSent { get; init; }
}
