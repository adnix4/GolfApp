using System.Security.Claims;
using Microsoft.EntityFrameworkCore;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Features.SuperAdmin;

namespace GolfFundraiserPro.Api.Common.Middleware;

/// <summary>
/// Guards and audits Super Admin support sessions. A support token is an
/// ordinary OrgAdmin token plus a supportSessionId claim, so it works on every
/// organizer endpoint; this middleware is what makes it different:
///   • a token whose session has been ended (or is unknown) gets 401 at once,
///     instead of living out its 60 minutes;
///   • every POST/PUT/PATCH/DELETE made with it is written to support_actions
///     (method, path, status; never the body).
/// Runs after UseAuthentication (it reads the validated claims). Requests
/// without the claim pass straight through.
/// </summary>
public class SupportAuditMiddleware
{
    private readonly RequestDelegate _next;

    public SupportAuditMiddleware(RequestDelegate next) => _next = next;

    public async Task InvokeAsync(HttpContext context, ApplicationDbContext db, IServiceScopeFactory scopes,
        ILogger<SupportAuditMiddleware> log)
    {
        var claim = context.User.FindFirstValue(SuperAdminService.ClaimSupportSessionId);
        if (claim is null || !Guid.TryParse(claim, out var sessionId))
        {
            await _next(context);
            return;
        }

        var session = await db.SupportSessions.AsNoTracking()
            .Where(s => s.Id == sessionId)
            .Select(s => new { s.EndedAt, s.OrgId, s.SuperAdminUserId })
            .FirstOrDefaultAsync(context.RequestAborted);
        if (session is null || session.EndedAt is not null)
        {
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            await context.Response.WriteAsJsonAsync(new
            {
                error = "This support session has ended. Open the organization again from the Super Admin console.",
                code  = "SUPPORT_SESSION_ENDED",
            });
            return;
        }

        var method = context.Request.Method;
        var path   = context.Request.Path.Value ?? string.Empty;
        // SignalR's negotiate is a POST but changes nothing.
        var isWrite = (HttpMethods.IsPost(method) || HttpMethods.IsPut(method)
                       || HttpMethods.IsPatch(method) || HttpMethods.IsDelete(method))
                      && !path.StartsWith("/hubs", StringComparison.OrdinalIgnoreCase);
        if (!isWrite)
        {
            await _next(context);
            return;
        }

        int? status = null;
        try
        {
            await _next(context);
            status = context.Response.StatusCode;
        }
        finally
        {
            // A thrown request reaches ExceptionHandlingMiddleware (outside this
            // one) only after this runs, so its final status isn't known here:
            // it is stored as null. A fresh scope keeps a failed SaveChanges in
            // the request's own DbContext from being retried with the audit row.
            try
            {
                await using var scope = scopes.CreateAsyncScope();
                var auditDb = scope.ServiceProvider.GetRequiredService<ApplicationDbContext>();
                auditDb.SupportActions.Add(new SupportAction
                {
                    Id               = Guid.NewGuid(),
                    SessionId        = sessionId,
                    SuperAdminUserId = session.SuperAdminUserId,
                    OrgId            = session.OrgId,
                    Action           = "request",
                    Method           = method,
                    Path             = path.Length > 500 ? path[..500] : path,
                    StatusCode       = status,
                    At               = DateTime.UtcNow,
                });
                await auditDb.SaveChangesAsync(CancellationToken.None);
            }
            catch (Exception ex)
            {
                log.LogError(ex, "Could not record support action {Method} {Path} for session {SessionId}",
                    method, path, sessionId);
            }
        }
    }
}
