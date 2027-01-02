// ─────────────────────────────────────────────────────────────────────────────
// Features/Teams/TeamService.cs — Team & Registration Business Logic
// ─────────────────────────────────────────────────────────────────────────────
//
// INVITE TOKEN SECURITY:
//   Invite tokens are HMAC-SHA256 signed payloads, NOT random strings.
//   Format: base64url( teamId:expiresAtUnix )
//   Signature: HMAC-SHA256( payload, JWT_SECRET )
//   Full token stored in DB: payload.signature
//
//   WHY HMAC vs RANDOM:
//     Random tokens require a DB lookup to validate.
//     HMAC tokens are self-verifying — we can validate without a DB round-trip.
//     The team ID is embedded in the token so we know WHICH team to add to.
//     The expiry is embedded so we don't need to check the DB for that either.
//
// AUTO-PAIR ALGORITHM (spec Phase 1 §5.3 — snake draft):
//   Input:  all unassigned free agents for an event
//   Output: new teams (or modified existing teams) with agents assigned
//
//   Steps:
//     1. Sort agents: by skillLevel (Competitive→Beginner), then handicapIndex ASC,
//        then ageGroup, then lastName (deterministic for equal agents)
//     2. If FillExistingTeams=true: fill partial teams first (sorted by spots available)
//     3. Group remaining agents into groups of playersPerTeam
//     4. For each group: create a new team, assign agents
//     5. Any remainder (< playersPerTeam agents): create one partial team or leave
//        unassigned based on whether the remainder >= 2
// ─────────────────────────────────────────────────────────────────────────────

using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using GolfFundraiserPro.Api.Common;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Domain.Enums;
using GolfFundraiserPro.Api.Features.Payments;
using GolfFundraiserPro.Api.Features.RealTime;

namespace GolfFundraiserPro.Api.Features.Teams;

public class TeamService
{
    private readonly ApplicationDbContext _db;
    private readonly IConfiguration _config;
    private readonly PaymentsService _payments;
    private readonly IRealTimeService _realTime;
    private readonly ILogger<TeamService> _logger;

    /// <summary>
    /// Sends the "set up your scorecard" welcome. Optional so the existing test
    /// constructions keep compiling; absent simply means no welcome email.
    /// </summary>
    private readonly Emails.EmailService? _email;

    /// <summary>Per-address ceiling on that welcome (EA7). Optional likewise.</summary>
    private readonly EmailCapLimiter? _emailCap;

    /// <summary>
    /// How long an invite lasts when the event has no future start time yet
    /// (a Draft with no date). See <see cref="InviteExpiry"/>.
    /// </summary>
    internal static readonly TimeSpan UndatedInviteLifetime = TimeSpan.FromDays(30);

    public TeamService(
        ApplicationDbContext db,
        IConfiguration config,
        PaymentsService payments,
        IRealTimeService realTime,
        ILogger<TeamService> logger,
        Emails.EmailService? email = null,
        EmailCapLimiter? emailCap = null)
    {
        _db       = db;
        _config   = config;
        _payments = payments;
        _realTime = realTime;
        _logger   = logger;
        _email    = email;
        _emailCap = emailCap;
    }

    // ── MODE 1: REGISTER FULL TEAM ────────────────────────────────────────────

    /// <summary>
    /// Registers a full team with all players in one call.
    /// Creates the team, all players, and generates an invite link for latecomers.
    /// The first player in the array becomes the team captain.
    /// </summary>
    public async Task<RegistrationConfirmResponse> RegisterTeamAsync(
        Guid orgId,
        Guid eventId,
        RegisterTeamRequest request,
        CancellationToken ct = default)
    {
        // One registration per event at a time, so the team limit is counted
        // after the last team was saved (TG1).
        var (evt, team, players) = await _db.TakeTurnAsync(
            WriteTurn.EventPlaces(eventId),
            () => CreateTeamAsync(orgId, eventId, request, ct), ct);

        _logger.LogInformation(
            "Registered team '{Name}' ({PlayerCount} players) for event {EventId}",
            team.Name, players.Count, eventId);

        // Ask them to set the app up now rather than at the registration desk.
        // Fire-and-forget: a mail outage must never fail a registration, and the
        // day-before reminder sweep catches anyone this misses.
        _ = Task.Run(() => SendJoinWelcomeAsync(evt, players, CancellationToken.None));

        var inviteUrl = BuildInviteUrl(evt, team);
        var teamResp  = await GetTeamByIdInternalAsync(team.Id, ct);

        // Entry fee is per golfer — the captain pays for everyone registered here
        // in one PaymentIntent (fee × roster size).
        string? entryFeeClientSecret = null;
        int?    entryFeeTotalCents   = null;
        var fee = ReadEntryFeeFromConfig(evt.ConfigJson);
        if (fee is > 0)
        {
            entryFeeTotalCents   = fee.Value * players.Count;
            entryFeeClientSecret = await TryCreateEntryFeeIntentAsync(
                players.Select(p => p.Id).ToList(), fee.Value, evt.Name, ct);
        }

        return new RegistrationConfirmResponse
        {
            Team                 = teamResp,
            InviteUrl            = team.InviteToken is not null ? inviteUrl : null,
            InviteExpiresAt      = team.InviteExpiresAt,
            EntryFeeClientSecret = entryFeeClientSecret,
            EntryFeeCents        = entryFeeTotalCents,
            EntryFeePerPlayerCents = fee is > 0 ? fee : null,
            Message              = $"Team '{team.Name}' registered successfully! " +
                                   (team.InviteToken is not null
                                       ? "Share the invite link to fill remaining spots."
                                       : "Your team is full."),
        };
    }

    /// <summary>The database half of <see cref="RegisterTeamAsync"/>. Runs inside the event's turn.</summary>
    private async Task<(Event Event, Team Team, List<Player> Players)> CreateTeamAsync(
        Guid orgId, Guid eventId, RegisterTeamRequest request, CancellationToken ct)
    {
        var evt = await GetOpenEventAsync(orgId, eventId, ct);

        // Check event capacity
        await ValidateTeamCapacityAsync(evt, ct);

        // Check for duplicate emails across this event
        await ValidateEmailsUniqueInEventAsync(
            eventId,
            request.Players.Select(p => p.Email),
            ct);

        var maxPlayers = request.MaxPlayers
            ?? ReadMaxPlayersFromConfig(evt.ConfigJson)
            ?? 4;

        if (request.Players.Count > maxPlayers)
            throw new ValidationException(
                $"This team allows a maximum of {maxPlayers} players, " +
                $"but {request.Players.Count} were provided.");

        // Create team
        var team = new Team
        {
            Id         = Guid.NewGuid(),
            EventId    = eventId,
            Name       = request.TeamName,
            MaxPlayers = (short)maxPlayers,
        };

        // Create players — first player is captain
        var players = request.Players.Select((p, i) => new Player
        {
            Id               = Guid.NewGuid(),
            TeamId           = team.Id,
            EventId          = eventId,
            FirstName        = p.FirstName,
            LastName         = p.LastName,
            Email            = p.Email.ToLowerInvariant(),
            Phone            = PhoneNumber.Normalize(p.Phone),
            HandicapIndex    = p.HandicapIndex,
            RegistrationType = RegistrationType.FullTeam,
            CheckInStatus    = CheckInStatus.Pending,
        }).ToList();

        // Set captain to first player
        team.CaptainPlayerId = players[0].Id;

        // Generate invite token (so teammates can join later if team isn't full)
        if (players.Count < maxPlayers)
        {
            var (token, expiresAt) = GenerateInviteToken(team.Id, evt);
            team.InviteToken      = token;
            team.InviteExpiresAt  = expiresAt;
        }

        _db.Teams.Add(team);
        _db.Players.AddRange(players);
        await _db.SaveChangesAsync(ct);

        return (evt, team, players);
    }

    // ── MODE 2: JOIN TEAM VIA INVITE ──────────────────────────────────────────

    /// <summary>
    /// Adds a player to an existing team using an invite token.
    /// Validates: token signature, token expiry, team not full, email not duplicate.
    /// </summary>
    public async Task<RegistrationConfirmResponse> JoinTeamAsync(
        Guid orgId,
        Guid eventId,
        JoinTeamRequest request,
        CancellationToken ct = default)
    {
        // In turn, so the last spot goes to one golfer (TG1).
        var (evt, team, player) = await _db.TakeTurnAsync(
            WriteTurn.EventPlaces(eventId),
            () => AddTeammateAsync(orgId, eventId, request, ct), ct);

        _logger.LogInformation(
            "Player '{Email}' joined team '{TeamName}' for event {EventId}",
            player.Email, team.Name, eventId);

        var teamResp   = await GetTeamByIdInternalAsync(team.Id, ct);
        var playerResp = MapToPlayerResponse(player);

        // Per-golfer fee: the joining golfer pays their own share at join time.
        string? entryFeeClientSecret = null;
        var fee = ReadEntryFeeFromConfig(evt.ConfigJson);
        if (fee is > 0)
        {
            entryFeeClientSecret = await TryCreateEntryFeeIntentAsync(
                [player.Id], fee.Value, evt.Name, ct);
        }

        return new RegistrationConfirmResponse
        {
            Team    = teamResp,
            Player  = playerResp,
            Message = $"You've joined '{team.Name}' successfully!",
            EntryFeeClientSecret = entryFeeClientSecret,
            EntryFeeCents        = fee is > 0 ? fee : null,
            EntryFeePerPlayerCents = fee is > 0 ? fee : null,
        };
    }

    /// <summary>The database half of <see cref="JoinTeamAsync"/>. Runs inside the event's turn.</summary>
    private async Task<(Event Event, Team Team, Player Player)> AddTeammateAsync(
        Guid orgId, Guid eventId, JoinTeamRequest request, CancellationToken ct)
    {
        var evt = await GetOpenEventAsync(orgId, eventId, ct);

        // Validate the invite token — extracts the team ID from the payload
        var teamId = ValidateInviteToken(request.InviteToken);

        var team = await _db.Teams
            .Include(t => t.Players)
            .FirstOrDefaultAsync(t => t.Id == teamId && t.EventId == eventId, ct);

        if (team is null)
            throw new NotFoundException("Team", teamId);

        // Check token matches what's stored and hasn't expired
        if (team.InviteToken != request.InviteToken)
            throw new ValidationException(
                "This invite link is no longer valid. Please ask the team captain for a new one.");

        if (team.InviteExpiresAt < DateTime.UtcNow)
            throw new ValidationException(
                "This invite link has expired. Please ask the team captain for a new one.");

        // Check team capacity
        if (team.Players.Count >= team.MaxPlayers)
            throw new ValidationException(
                $"This team is full ({team.MaxPlayers}/{team.MaxPlayers} players).");

        // Check email uniqueness in this event
        await ValidateEmailsUniqueInEventAsync(
            eventId, [request.Player.Email], ct);

        var player = new Player
        {
            Id               = Guid.NewGuid(),
            TeamId           = team.Id,
            EventId          = eventId,
            FirstName        = request.Player.FirstName,
            LastName         = request.Player.LastName,
            Email            = request.Player.Email.ToLowerInvariant(),
            Phone            = PhoneNumber.Normalize(request.Player.Phone),
            HandicapIndex    = request.Player.HandicapIndex,
            RegistrationType = RegistrationType.IndividualJoin,
            CheckInStatus    = CheckInStatus.Pending,
        };

        // Count before Add: EF fixup puts the new player into team.Players at Add,
        // so counting after would close the link one golfer early.
        var fillsTeam = team.Players.Count + 1 >= team.MaxPlayers;

        _db.Players.Add(player);

        // If team is now full, clear the invite token so it can't be used again
        if (fillsTeam)
        {
            team.InviteToken     = null;
            team.InviteExpiresAt = null;
        }

        await _db.SaveChangesAsync(ct);

        return (evt, team, player);
    }

    // ── MODE 3: FREE AGENT REGISTRATION ──────────────────────────────────────

    /// <summary>
    /// Registers a solo player in the free agent pool.
    /// They have no team until the organizer assigns or auto-pairs them.
    /// </summary>
    public async Task<RegistrationConfirmResponse> RegisterFreeAgentAsync(
        Guid orgId,
        Guid eventId,
        RegisterFreeAgentRequest request,
        CancellationToken ct = default)
    {
        var evt = await GetOpenEventAsync(orgId, eventId, ct);

        // Verify free agent registration is enabled for this event
        var config = DeserializeConfig(evt.ConfigJson);
        if (config.FreeAgentEnabled != true)
            throw new ValidationException(
                "Free agent registration is not enabled for this event.");

        await ValidateEmailsUniqueInEventAsync(
            eventId, [request.Player.Email], ct);

        var player = new Player
        {
            Id               = Guid.NewGuid(),
            TeamId           = null,     // no team yet — free agent
            EventId          = eventId,
            FirstName        = request.Player.FirstName,
            LastName         = request.Player.LastName,
            Email            = request.Player.Email.ToLowerInvariant(),
            Phone            = PhoneNumber.Normalize(request.Player.Phone),
            HandicapIndex    = request.Player.HandicapIndex,
            RegistrationType = RegistrationType.FreeAgent,
            SkillLevel       = request.SkillLevel,
            AgeGroup         = request.AgeGroup,
            PairingNote      = request.PairingNote,
            CheckInStatus    = CheckInStatus.Pending,
        };

        _db.Players.Add(player);
        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "Free agent '{Email}' registered for event {EventId}",
            player.Email, eventId);

        var playerResp = MapToPlayerResponse(player);

        // Per-golfer fee applies to free agents too.
        string? entryFeeClientSecret = null;
        var fee = ReadEntryFeeFromConfig(evt.ConfigJson);
        if (fee is > 0)
        {
            entryFeeClientSecret = await TryCreateEntryFeeIntentAsync(
                [player.Id], fee.Value, evt.Name, ct);
        }

        return new RegistrationConfirmResponse
        {
            // No team yet — return a minimal team shell
            Team    = new TeamResponse { Name = "Free Agent Pool" },
            Player  = playerResp,
            Message = "You've been added to the free agent pool. " +
                      "The organizer will assign you to a team before the event.",
            EntryFeeClientSecret = entryFeeClientSecret,
            EntryFeeCents        = fee is > 0 ? fee : null,
            EntryFeePerPlayerCents = fee is > 0 ? fee : null,
        };
    }

    // ── GET TEAM ──────────────────────────────────────────────────────────────

    public async Task<TeamResponse> GetTeamAsync(
        Guid orgId,
        Guid eventId,
        Guid teamId,
        CancellationToken ct = default)
    {
        // Verify event belongs to org
        var eventExists = await _db.Events
            .AnyAsync(e => e.Id == eventId && e.OrgId == orgId, ct);
        if (!eventExists)
            throw new NotFoundException("Event", eventId);

        // The team must be in THIS event. Team ids are on public leaderboards, so
        // checking only the event let any organizer read any team's emails (TG2).
        if (!await _db.Teams.AnyAsync(t => t.Id == teamId && t.EventId == eventId, ct))
            throw new NotFoundException("Team", teamId);

        return await GetTeamByIdInternalAsync(teamId, ct);
    }

    // ── GET ALL TEAMS ─────────────────────────────────────────────────────────

    public async Task<List<TeamResponse>> GetAllTeamsAsync(
        Guid orgId,
        Guid eventId,
        CancellationToken ct = default)
    {
        var eventExists = await _db.Events
            .AnyAsync(e => e.Id == eventId && e.OrgId == orgId, ct);
        if (!eventExists)
            throw new NotFoundException("Event", eventId);

        var teams = await _db.Teams
            .AsNoTracking()
            .Include(t => t.Players)
            .Where(t => t.EventId == eventId)
            .OrderBy(t => t.Name)
            .ToListAsync(ct);

        return teams.Select(MapToTeamResponse).ToList();
    }

    // ── CHECK IN TEAM ─────────────────────────────────────────────────────────

    public async Task<TeamResponse> CheckInTeamAsync(
        Guid orgId,
        Guid eventId,
        Guid teamId,
        CancellationToken ct = default)
    {
        var team = await _db.Teams
            .Include(t => t.Players)
            .Include(t => t.Event)
            .FirstOrDefaultAsync(t =>
                t.Id == teamId &&
                t.EventId == eventId &&
                t.Event.OrgId == orgId, ct);

        if (team is null)
            throw new NotFoundException("Team", teamId);

        if (!Events.EventStatusRules.CheckInAllowed(team.Event.Status))
            throw new ValidationException(
                $"Check-in is only available while the event is Active or Scoring. Current status: {team.Event.Status}.");

        // Checking a team in checks in every golfer on it. The team flag alone is
        // not enough: the auction's saved-card waiver keys off the PLAYER's
        // check-in status (AuctionBidRules.NeedsPaymentMethod), so a team-only
        // flip would leave every golfer unable to bid.
        var now = DateTime.UtcNow;
        foreach (var player in team.Players)
        {
            if (player.CheckInStatus == CheckInStatus.CheckedIn) continue;  // idempotent
            player.CheckInStatus = CheckInStatus.CheckedIn;
            player.CheckInAt     = now;
        }

        // Complete is the same terminal state PlayerService.CheckInAsync reaches
        // when the last golfer on a team checks in, so both routes converge.
        team.CheckInStatus = CheckInStatus.Complete;
        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "Checked in team {TeamId} ({PlayerCount} golfers) for event {EventId}",
            teamId, team.Players.Count, eventId);

        if (!string.IsNullOrEmpty(team.Event.EventCode))
            await _realTime.SendCheckInUpdatedAsync(
                team.Event.EventCode, eventId, team.Players.Select(p => p.Id).ToList(), ct);

        return MapToTeamResponse(team);
    }

    // ── MARK FEE PAID ─────────────────────────────────────────────────────────

    public async Task<TeamResponse> MarkFeePaidAsync(
        Guid orgId,
        Guid eventId,
        Guid teamId,
        CancellationToken ct = default)
    {
        var team = await _db.Teams
            .Include(t => t.Players)
            .Include(t => t.Event)
            .FirstOrDefaultAsync(t =>
                t.Id == teamId &&
                t.EventId == eventId &&
                t.Event.OrgId == orgId, ct);

        if (team is null)
            throw new NotFoundException("Team", teamId);

        MarkTeamPlayersPaid(team, paid: true);
        await _db.SaveChangesAsync(ct);
        return MapToTeamResponse(team);
    }

    /// <summary>
    /// Organizer cash/check override: records the per-golfer fee against every
    /// golfer on the roster (or clears it). The player rows are the record —
    /// teams.entry_fee_paid is written for continuity with pre-Phase14 data but
    /// is never read back (see MapToTeamResponse), so it cannot go stale against
    /// the roster the way it used to.
    /// </summary>
    private static void MarkTeamPlayersPaid(Team team, bool paid)
    {
        var fee = ReadEntryFeeFromConfig(team.Event?.ConfigJson) ?? 0;
        team.EntryFeePaid = paid;
        foreach (var p in team.Players)
        {
            if (paid && p.EntryFeePaidCents == 0)
            {
                p.EntryFeePaidCents = fee;
                p.EntryFeePaidAt    = DateTime.UtcNow;
            }
            else if (!paid)
            {
                p.EntryFeePaidCents = 0;
                p.EntryFeePaidAt    = null;
            }
        }
    }

    // ── UPDATE TEAM ───────────────────────────────────────────────────────────

    public async Task<TeamResponse> UpdateTeamAsync(
        Guid orgId,
        Guid eventId,
        Guid teamId,
        UpdateTeamRequest request,
        CancellationToken ct = default)
    {
        var team = await _db.Teams
            .Include(t => t.Players)
            .Include(t => t.Event)
            .FirstOrDefaultAsync(t =>
                t.Id == teamId &&
                t.EventId == eventId &&
                t.Event.OrgId == orgId, ct);

        if (team is null)
            throw new NotFoundException("Team", teamId);

        if (request.Name is not null)         team.Name = request.Name;
        if (request.EntryFeePaid.HasValue)    MarkTeamPlayersPaid(team, request.EntryFeePaid.Value);
        if (request.MaxPlayers.HasValue)      team.MaxPlayers = request.MaxPlayers.Value;

        await _db.SaveChangesAsync(ct);
        return MapToTeamResponse(team);
    }

    // ── DELETE TEAM ───────────────────────────────────────────────────────────

    /// <summary>
    /// Permanently removes an empty team from the event.
    /// Refused if the team still has players assigned.
    /// </summary>
    public async Task DeleteTeamAsync(
        Guid orgId,
        Guid eventId,
        Guid teamId,
        CancellationToken ct = default)
    {
        var team = await _db.Teams
            .Include(t => t.Players)
            .FirstOrDefaultAsync(t =>
                t.Id == teamId &&
                t.EventId == eventId &&
                t.Event.OrgId == orgId, ct);

        if (team is null)
            throw new NotFoundException("Team", teamId);

        if (team.Players.Count > 0)
            throw new ValidationException(
                $"Cannot remove '{team.Name}' — it still has {team.Players.Count} player(s). " +
                "Move or remove all players first.");

        _db.Teams.Remove(team);
        await _db.SaveChangesAsync(ct);
    }

    // ── INVITE PREVIEW ────────────────────────────────────────────────────────

    /// <summary>
    /// Returns a preview of the team for the invite link landing page.
    /// Called before the player submits the join form.
    /// Does NOT require authentication — the token is the auth.
    /// </summary>
    public async Task<TeamInvitePreviewResponse> GetInvitePreviewAsync(
        Guid eventId,
        string inviteToken,
        CancellationToken ct = default)
    {
        var teamId = ValidateInviteToken(inviteToken);

        var team = await _db.Teams
            .AsNoTracking()
            .Include(t => t.Players)
            .Include(t => t.Event)
            .FirstOrDefaultAsync(t => t.Id == teamId && t.EventId == eventId, ct);

        if (team is null || team.InviteToken != inviteToken)
            throw new NotFoundException("This invite link is not valid.");

        if (team.InviteExpiresAt < DateTime.UtcNow)
            throw new ValidationException("This invite link has expired.");

        var spotsRemaining = team.MaxPlayers - team.Players.Count;

        return new TeamInvitePreviewResponse
        {
            TeamId         = team.Id,
            TeamName       = team.Name,
            EventName      = team.Event.Name,
            // Show first names only — don't expose full names pre-join
            PlayerNames    = team.Players
                .Select(p => $"{p.FirstName} {p.LastName[0]}.")
                .ToList(),
            SpotsRemaining = spotsRemaining,
            IsFull         = spotsRemaining <= 0,
        };
    }

    // ── REGENERATE INVITE ─────────────────────────────────────────────────────

    public async Task<RegenerateInviteResponse> RegenerateInviteAsync(
        Guid orgId,
        Guid eventId,
        Guid teamId,
        CancellationToken ct = default)
    {
        var team = await _db.Teams
            .Include(t => t.Players)
            .Include(t => t.Event).ThenInclude(e => e.Organization)
            .FirstOrDefaultAsync(t =>
                t.Id == teamId &&
                t.EventId == eventId &&
                t.Event.OrgId == orgId, ct);

        if (team is null)
            throw new NotFoundException("Team", teamId);

        if (team.Players.Count >= team.MaxPlayers)
            throw new ValidationException("This team is already full — no invite needed.");

        var (token, expiresAt) = GenerateInviteToken(team.Id, team.Event);
        team.InviteToken      = token;
        team.InviteExpiresAt  = expiresAt;

        await _db.SaveChangesAsync(ct);

        return new RegenerateInviteResponse
        {
            InviteToken = token,
            InviteUrl   = BuildInviteUrl(team.Event, team),
            ExpiresAt   = expiresAt,
        };
    }

    // ── TEAMMATE INVITE (mobile Team screen) ──────────────────────────────────

    /// <summary>
    /// Any golfer on a team can invite another while registration is open and
    /// the team has room. <paramref name="issueLink"/> false (GET) only reports
    /// whether to show the button; true (POST) also returns the link, minting
    /// one when the team has none (a desk-registered or once-full team) or it
    /// expired. A working link is never replaced: ones already sent stay valid.
    ///
    /// Auth is the per-player session token from /join. A wrong token gets the
    /// same NotFound as a missing player, like the profile edit.
    /// </summary>
    public async Task<TeammateInviteResponse> GetTeammateInviteAsync(
        Guid playerId, string? sessionToken, bool issueLink, CancellationToken ct = default)
    {
        var player = await _db.Players
            .Include(p => p.Team!).ThenInclude(t => t.Players)
            .Include(p => p.Event).ThenInclude(e => e.Organization)
            .FirstOrDefaultAsync(p => p.Id == playerId, ct);

        if (player is null || !Common.PlayerSessionAuth.Matches(player.SessionToken, sessionToken))
            throw new NotFoundException("Player", playerId);

        var team = player.Team;
        var evt  = player.Event;
        var spotsLeft = team is null ? 0 : Math.Max(0, team.MaxPlayers - team.Players.Count);

        string? reason =
            team is null                    ? "You're not on a team yet."
            : !IsOpenForRegistration(evt)   ? "Registration for this event has closed."
            : spotsLeft == 0                ? "Your team is full."
            : null;

        var response = new TeammateInviteResponse
        {
            CanInvite = reason is null,
            Reason    = reason,
            SpotsLeft = spotsLeft,
            TeamName  = team?.Name ?? string.Empty,
            EventName = evt.Name,
        };
        if (!issueLink) return response;
        if (reason is not null) throw new ValidationException(reason);

        if (team!.InviteToken is null || team.InviteExpiresAt is null || team.InviteExpiresAt <= DateTime.UtcNow)
        {
            var (token, expiresAt) = GenerateInviteToken(team.Id, evt);
            team.InviteToken     = token;
            team.InviteExpiresAt = expiresAt;
            await _db.SaveChangesAsync(ct);

            _logger.LogInformation(
                "Player {PlayerId} issued a teammate invite for team {TeamId}", playerId, team.Id);
        }

        return response with
        {
            InviteUrl = BuildInviteUrl(evt, team),
            ExpiresAt = team.InviteExpiresAt,
        };
    }

    // ── FREE AGENT BOARD ──────────────────────────────────────────────────────

    /// <summary>
    /// Returns all unassigned free agents for the Free Agent Board.
    /// Sorted by skill level then handicap for easy visual scanning.
    /// </summary>
    public async Task<List<FreeAgentResponse>> GetFreeAgentsAsync(
        Guid orgId,
        Guid eventId,
        CancellationToken ct = default)
    {
        var eventExists = await _db.Events
            .AnyAsync(e => e.Id == eventId && e.OrgId == orgId, ct);
        if (!eventExists)
            throw new NotFoundException("Event", eventId);

        // Fetch unfiltered, sort in memory — EF translates (int)SkillLevel to
        // skill_level::int which fails because the column stores text enum values.
        var agents = await _db.Players
            .AsNoTracking()
            .Where(p =>
                p.EventId == eventId &&
                p.TeamId == null &&
                (p.RegistrationType == RegistrationType.FreeAgent ||
                 p.RegistrationType == RegistrationType.FreeAgentAssigned))
            .ToListAsync(ct);

        return agents
            .OrderBy(p => p.SkillLevel.HasValue ? (int)p.SkillLevel : 99)
            .ThenBy(p => p.HandicapIndex ?? 99)
            .ThenBy(p => p.LastName)
            .Select(MapToFreeAgentResponse)
            .ToList();
    }

    // ── MANUAL FREE AGENT ASSIGNMENT ──────────────────────────────────────────

    /// <summary>
    /// Assigns a specific free agent to a specific team.
    /// Validates team has capacity and player is still unassigned.
    /// </summary>
    public Task<TeamResponse> AssignFreeAgentAsync(
        Guid orgId,
        Guid eventId,
        AssignFreeAgentRequest request,
        CancellationToken ct = default) =>
        _db.TakeTurnAsync(WriteTurn.EventPlaces(eventId),
            () => AssignInTurnAsync(orgId, eventId, request, ct), ct);

    private async Task<TeamResponse> AssignInTurnAsync(
        Guid orgId, Guid eventId, AssignFreeAgentRequest request, CancellationToken ct)
    {
        // Load both player and team, verifying they belong to this event/org
        var player = await _db.Players
            .FirstOrDefaultAsync(p =>
                p.Id == request.PlayerId &&
                p.EventId == eventId &&
                p.TeamId == null, ct);

        if (player is null)
            throw new NotFoundException(
                "Player not found, or they are already assigned to a team.");

        var team = await _db.Teams
            .Include(t => t.Players)
            .FirstOrDefaultAsync(t =>
                t.Id == request.TeamId &&
                t.EventId == eventId &&
                t.Event.OrgId == orgId, ct);

        if (team is null)
            throw new NotFoundException("Team", request.TeamId);

        if (team.Players.Count >= team.MaxPlayers)
            throw new ValidationException(
                $"Team '{team.Name}' is full ({team.MaxPlayers}/{team.MaxPlayers} players).");

        player.TeamId           = team.Id;
        player.RegistrationType = RegistrationType.FreeAgentAssigned;

        await _db.SaveChangesAsync(ct);

        _logger.LogInformation(
            "Assigned free agent {PlayerId} to team '{TeamName}' in event {EventId}",
            player.Id, team.Name, eventId);

        return await GetTeamByIdInternalAsync(team.Id, ct);
    }

    // ── AUTO-PAIR ─────────────────────────────────────────────────────────────

    /// <summary>
    /// Snake-draft auto-pair: assigns all unassigned free agents to teams.
    ///
    /// ALGORITHM:
    ///   1. Load all teamless free agents, sorted by skill/handicap/age/name
    ///   2. If FillExistingTeams=true: fill partial teams first
    ///   3. Group remaining agents into squads of playersPerTeam
    ///   4. Create new teams for each full squad; partial squad (≥2) gets its own team
    ///   5. Single leftover agent (if any) is left unassigned
    /// </summary>
    public Task<AutoPairResultResponse> AutoPairAsync(
        Guid orgId,
        Guid eventId,
        AutoPairRequest request,
        CancellationToken ct = default) =>
        _db.TakeTurnAsync(WriteTurn.EventPlaces(eventId),
            () => AutoPairInTurnAsync(orgId, eventId, request, ct), ct);

    private async Task<AutoPairResultResponse> AutoPairInTurnAsync(
        Guid orgId, Guid eventId, AutoPairRequest request, CancellationToken ct)
    {
        var evt = await _db.Events
            .Include(e => e.Teams)
                .ThenInclude(t => t.Players)
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct);

        if (evt is null)
            throw new NotFoundException("Event", eventId);

        var playersPerTeam = (int)(request.PlayersPerTeam
            ?? ReadMaxPlayersFromConfig(evt.ConfigJson)
            ?? 4);

        // Load all unassigned free agents (excluding walk-ups)
        var agents = await _db.Players
            .Where(p =>
                p.EventId == eventId &&
                p.TeamId == null &&
                p.RegistrationType == RegistrationType.FreeAgent)
            .ToListAsync(ct);

        if (!agents.Any())
        {
            return new AutoPairResultResponse
            {
                Teams = new List<TeamResponse>(),
                AgentsAssigned = 0,
                Message = "No unassigned free agents found."
            };
        }

        // ── STEP 1: Sort agents for balanced snake draft ───────────────────
        // Skill order: Competitive(0) → Advanced(1) → Intermediate(2) → Beginner(3) → null(4)
        var sorted = agents
            .OrderBy(p => p.SkillLevel.HasValue ? (int)p.SkillLevel : 4)
            .ThenBy(p => p.HandicapIndex ?? 99.0)
            .ThenBy(p => p.AgeGroup.HasValue ? (int)p.AgeGroup : 99)
            .ThenBy(p => p.LastName)
            .ToList();

        var modifiedTeams = new List<Team>();
        var createdTeams  = new List<Team>();

        // ── STEP 2: Fill existing partial teams first ──────────────────────
        if (request.FillExistingTeams)
        {
            var partialTeams = evt.Teams
                .Where(t => t.Players.Count < t.MaxPlayers && t.Players.Count > 0)
                .OrderByDescending(t => t.Players.Count) // fill most-full first
                .ToList();

            foreach (var team in partialTeams)
            {
                var spotsAvailable = team.MaxPlayers - team.Players.Count;
                var toAssign       = sorted.Take(spotsAvailable).ToList();
                sorted.RemoveRange(0, toAssign.Count);

                foreach (var agent in toAssign)
                {
                    agent.TeamId           = team.Id;
                    agent.RegistrationType = RegistrationType.FreeAgentAssigned;
                }

                if (toAssign.Any()) modifiedTeams.Add(team);
                if (!sorted.Any()) break;
            }
        }

        // ── STEP 3: Group remaining agents into new teams ──────────────────
        var teamNumber = evt.Teams.Count + 1;

        while (sorted.Count >= 2) // need at least 2 to make a valid team
        {
            var squad = sorted.Take(playersPerTeam).ToList();
            sorted.RemoveRange(0, squad.Count);

            var newTeam = new Team
            {
                Id         = Guid.NewGuid(),
                EventId    = eventId,
                Name       = $"{request.TeamNamePrefix} {teamNumber++}",
                MaxPlayers = (short)playersPerTeam,
            };

            foreach (var agent in squad)
            {
                agent.TeamId           = newTeam.Id;
                agent.RegistrationType = RegistrationType.FreeAgentAssigned;
            }

            _db.Teams.Add(newTeam);
            createdTeams.Add(newTeam);
        }

        await _db.SaveChangesAsync(ct);

        // Build response
        var allAffectedTeamIds = modifiedTeams.Select(t => t.Id)
            .Concat(createdTeams.Select(t => t.Id))
            .ToList();

        var teamResponses = new List<TeamResponse>();
        foreach (var id in allAffectedTeamIds)
            teamResponses.Add(await GetTeamByIdInternalAsync(id, ct));

        _logger.LogInformation(
            "Auto-paired {AgentCount} free agents into {NewTeams} new teams " +
            "and {ModifiedTeams} existing teams for event {EventId}",
            agents.Count - sorted.Count,
            createdTeams.Count,
            modifiedTeams.Count,
            eventId);

        return new AutoPairResultResponse
        {
            Teams          = teamResponses,
            AgentsAssigned = agents.Count - sorted.Count,
            TeamsCreated   = createdTeams.Count,
            TeamsModified  = modifiedTeams.Count,
            Unassigned     = sorted.Select(MapToFreeAgentResponse).ToList(),
        };
    }

    // ── PRIVATE HELPERS ───────────────────────────────────────────────────────

    /// <summary>
    /// Loads the event and verifies it is open for registration.
    /// Draft     — organizer pre-loading the roster before opening registration.
    /// Registration — public registration is live.
    /// Active + allowWalkUps — day-of walk-up additions.
    /// </summary>
    private async Task<Event> GetOpenEventAsync(
        Guid orgId, Guid eventId, CancellationToken ct)
    {
        // Organization for its slug: the invite link and the join email use it.
        var evt = await _db.Events
            .Include(e => e.Organization)
            .FirstOrDefaultAsync(e => e.Id == eventId && e.OrgId == orgId, ct);

        if (evt is null)
            throw new NotFoundException("Event", eventId);

        if (!IsOpenForRegistration(evt))
            throw new ValidationException(
                evt.Status == EventStatus.Active
                    ? "Walk-up registration must be enabled in event settings to add teams to an Active event."
                    : $"Teams cannot be added to a {evt.Status.ToString().ToLower()} event.");

        return evt;
    }

    /// <summary>
    /// Whether golfers can still register or join a team: Draft (test mode),
    /// Registration, or Active with walk-ups allowed. The teammate-invite button
    /// uses the same rule, so it only appears while its link would work.
    /// </summary>
    private bool IsOpenForRegistration(Event evt) =>
        Events.EventStatusRules.RegistrationOpen(
            evt.Status, DeserializeConfig(evt.ConfigJson).AllowWalkUps ?? false);

    /// <summary>
    /// Checks that the event hasn't reached its max_teams limit.
    /// </summary>
    private async Task ValidateTeamCapacityAsync(Event evt, CancellationToken ct)
    {
        var config   = DeserializeConfig(evt.ConfigJson);
        var maxTeams = config.MaxTeams;
        if (!maxTeams.HasValue) return; // no limit

        var currentCount = await _db.Teams.CountAsync(t => t.EventId == evt.Id, ct);
        if (currentCount >= maxTeams.Value)
            throw new ValidationException(
                $"This event has reached its maximum of {maxTeams} teams.");
    }

    /// <summary>
    /// Ensures no provided email already exists in this event.
    /// Prevents double-registration and duplicate-email team submissions.
    /// </summary>
    private async Task ValidateEmailsUniqueInEventAsync(
        Guid eventId,
        IEnumerable<string> emails,
        CancellationToken ct)
    {
        var normalised   = emails.Select(e => e.ToLowerInvariant()).ToList();
        var duplicates   = await _db.Players
            .Where(p => p.EventId == eventId && normalised.Contains(p.Email))
            .Select(p => p.Email)
            .ToListAsync(ct);

        if (duplicates.Any())
            throw new ConflictException(
                $"The following email(s) are already registered for this event: " +
                $"{string.Join(", ", duplicates)}");
    }

    // Token generation and validation are now in InviteTokenHelper (pure, testable).

    private (string token, DateTime expiresAt) GenerateInviteToken(Guid teamId, Event evt)
    {
        var secret = _config["JWT_SECRET"]
            ?? throw new InvalidOperationException("JWT_SECRET not configured");
        return InviteTokenHelper.Generate(teamId, secret, InviteExpiry(evt, DateTime.UtcNow));
    }

    /// <summary>
    /// A captain may register weeks out, so a teammate invite lasts until the
    /// round starts rather than a fixed window. With no future start time (an
    /// undated Draft) it falls back to <see cref="UndatedInviteLifetime"/>.
    /// Registration status still gates joining, and a full team drops its token.
    /// </summary>
    internal static DateTime InviteExpiry(Event evt, DateTime nowUtc) =>
        evt.StartAt is { } start && start > nowUtc
            ? start
            : nowUtc.Add(UndatedInviteLifetime);

    private Guid ValidateInviteToken(string token)
    {
        var secret = _config["JWT_SECRET"]
            ?? throw new InvalidOperationException("JWT_SECRET not configured");
        return InviteTokenHelper.Validate(token, secret);
    }

    /// <summary>
    /// Emails each newly registered golfer a link that sets their scorecard up
    /// before event day. Every golfer who acts on it is one who does not join
    /// from the first tee — see JoinNudgeEmail for why that matters.
    ///
    /// Never throws: called fire-and-forget off the registration path.
    /// </summary>
    internal async Task SendJoinWelcomeAsync(
        Event evt, List<Player> players, CancellationToken ct)
    {
        if (_email is null || !_email.IsConfigured) return;

        // Draft events are the test/preview mode, seeded with fake addresses.
        if (evt.Status is EventStatus.Draft) return;

        var webBaseUrl = Common.AccountLinks.WebBaseUrl(_config);

        var orgSlug = evt.Organization?.Slug ?? evt.OrgId.ToString();
        var joinUrl = Emails.JoinNudgeEmail.BuildJoinUrl(webBaseUrl, orgSlug, evt.EventCode);

        foreach (var player in players)
        {
            if (string.IsNullOrWhiteSpace(player.Email)) continue;
            // The registration itself stands; only the email is skipped.
            if (_emailCap is not null && !await _emailCap.TryTakeAsync(
                    "welcome", player.Email, EmailCapLimiter.WelcomesPerDay, TimeSpan.FromDays(1)))
            {
                _logger.LogWarning("Welcome email cap reached for '{Email}'", player.Email);
                continue;
            }
            try
            {
                await _email.SendTransactionalAsync(
                    player.Email,
                    player.FirstName,
                    $"You're registered for {evt.Name}",
                    Emails.JoinNudgeEmail.BuildWelcomeHtml(
                        player.FirstName, evt.Name, evt.EventCode, joinUrl, evt.StartAt,
                        QR.CheckInToken.ImageUrl(_config, player.Id, evt.Id)),
                    ct);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(
                    ex, "Join welcome email failed for '{Email}' on event '{Code}'",
                    player.Email, evt.EventCode);
            }
        }
    }

    /// <summary>
    /// The link a captain sends to teammates. Absolute, because it leaves the
    /// app (text message, email); the web /join page reads the token and opens
    /// "Join a Team" pre-filled. Matches the Next.js route
    /// /e/{orgSlug}/{eventCode}/join?token={inviteToken}.
    /// </summary>
    private string BuildInviteUrl(Event evt, Team team)
    {
        var orgSlug = evt.Organization?.Slug ?? evt.OrgId.ToString();
        return $"{Common.AccountLinks.WebBaseUrl(_config)}/e/{orgSlug}/{evt.EventCode}" +
               $"/join?token={Uri.EscapeDataString(team.InviteToken ?? string.Empty)}";
    }

    private async Task<TeamResponse> GetTeamByIdInternalAsync(Guid teamId, CancellationToken ct)
    {
        var team = await _db.Teams
            .Include(t => t.Players)
            .FirstOrDefaultAsync(t => t.Id == teamId, ct)
            ?? throw new NotFoundException("Team", teamId);

        return MapToTeamResponse(team);
    }

    /// <summary>
    /// A8: registration must never fail because the payment rail is down.
    /// Stripe errors (bad/missing key, outage) are logged and swallowed — the
    /// golfer is registered and the response carries a null client secret, which
    /// the mobile app renders as "pay at event check-in" (organizer can still
    /// mark-paid at the door).
    /// </summary>
    private async Task<string?> TryCreateEntryFeeIntentAsync(
        IReadOnlyList<Guid> playerIds, int feePerPlayerCents, string eventName, CancellationToken ct)
    {
        try
        {
            return await _payments.CreateEntryFeePaymentIntentAsync(
                playerIds, feePerPlayerCents, eventName, ct);
        }
        catch (Exception ex) when (ex is Stripe.StripeException or InvalidOperationException)
        {
            _logger.LogError(ex,
                "Entry-fee PaymentIntent creation failed for {Count} golfer(s) on '{Event}' — "
                + "registration continues without online payment",
                playerIds.Count, eventName);
            return null;
        }
    }

    private static int? ReadMaxPlayersFromConfig(string? json)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(json)) return null;
            var doc = JsonDocument.Parse(json);
            return doc.RootElement.TryGetProperty("maxPlayers", out var v)
                ? v.GetInt32()
                : null;
        }
        catch { return null; }
    }

    private static int? ReadEntryFeeFromConfig(string? json)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(json)) return null;
            var doc = JsonDocument.Parse(json);
            return doc.RootElement.TryGetProperty("entryFeeCents", out var v) && v.ValueKind == JsonValueKind.Number
                ? v.GetInt32()
                : null;
        }
        catch { return null; }
    }

    private sealed record EventConfig(bool? AllowWalkUps, int? MaxTeams, bool? FreeAgentEnabled);

    private static EventConfig DeserializeConfig(string? json)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(json)) return new EventConfig(null, null, null);
            var doc = JsonDocument.Parse(json);
            bool? allowWalkUps = doc.RootElement.TryGetProperty("allowWalkUps",     out var aw) && aw.ValueKind is JsonValueKind.True or JsonValueKind.False ? aw.GetBoolean() : null;
            int?  maxTeams     = doc.RootElement.TryGetProperty("maxTeams",         out var mt) && mt.ValueKind == JsonValueKind.Number ? mt.GetInt32()   : null;
            bool? freeAgent    = doc.RootElement.TryGetProperty("freeAgentEnabled", out var fa) && fa.ValueKind is JsonValueKind.True or JsonValueKind.False ? fa.GetBoolean() : null;
            return new EventConfig(allowWalkUps, maxTeams, freeAgent);
        }
        catch
        {
            return new EventConfig(null, null, null);
        }
    }

    private static TeamResponse MapToTeamResponse(Team team) => new()
    {
        Id              = team.Id,
        EventId         = team.EventId,
        Name            = team.Name,
        CaptainPlayerId = team.CaptainPlayerId,
        StartingHole    = team.StartingHole,
        TeeTime         = team.TeeTime,
        // Fee is per golfer: the team reads as paid only when every golfer has.
        //
        // The legacy teams.entry_fee_paid flag is deliberately NOT consulted.
        // OR-ing it in made the flag sticky and authoritative, so a team read as
        // fully paid whatever its roster actually paid — which broke in both
        // directions: teams marked paid before Phase14 kept the flag while the
        // migration left every player at 0 cents (no backfill), and a golfer
        // added to an already-paid team was reported paid without ever paying.
        // Registration said "Fees Paid" while Fundraising, which counts golfers,
        // disagreed. Phase14's own migration note is the contract here:
        // "teams.entry_fee_paid is retained for now but no longer read; the
        // team's paid state is derived from its players."
        EntryFeePaid    = team.Players.Count > 0 && team.Players.All(p => p.EntryFeePaidCents > 0),
        PlayersPaid     = team.Players.Count(p => p.EntryFeePaidCents > 0),
        MaxPlayers      = team.MaxPlayers,
        CheckInStatus   = team.CheckInStatus.ToString(),
        HasInviteLink   = team.InviteToken is not null,
        InviteExpiresAt = team.InviteExpiresAt,
        Players         = team.Players.Select(MapToPlayerResponse).ToList(),
    };

    /// <summary>
    /// Delegates to the one shared projection in PlayerService — this used to be
    /// a second hand-maintained copy and it drifted. Do not re-inline it.
    /// </summary>
    private static PlayerResponse MapToPlayerResponse(Player p) =>
        Players.PlayerService.MapToPlayerResponse(p);

    private static FreeAgentResponse MapToFreeAgentResponse(Player p) => new()
    {
        Id            = p.Id,
        FirstName     = p.FirstName,
        LastName      = p.LastName,
        Email         = p.Email,
        HandicapIndex = p.HandicapIndex,
        SkillLevel    = p.SkillLevel?.ToString(),
        AgeGroup      = p.AgeGroup?.ToString(),
        PairingNote   = p.PairingNote,
        CheckInStatus = p.CheckInStatus.ToString(),
        RegisteredAt  = DateTime.UtcNow,
    };
}
