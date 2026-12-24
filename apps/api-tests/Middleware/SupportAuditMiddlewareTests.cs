using System.Security.Claims;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Storage;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;
using GolfFundraiserPro.Api.Common.Middleware;
using GolfFundraiserPro.Api.Data;
using GolfFundraiserPro.Api.Domain.Entities;
using GolfFundraiserPro.Api.Features.SuperAdmin;

namespace WebAPI.Tests.Middleware;

/// <summary>
/// SupportAuditMiddleware: a support-session token dies when its session is
/// ended, and every write made with a live one is recorded.
/// </summary>
public class SupportAuditMiddlewareTests
{
    private sealed class H
    {
        public ServiceProvider Services = null!;
        public ApplicationDbContext Db = null!;
        public Guid OrgId;
        public Guid SessionId;
        public bool NextCalled;
    }

    private static async Task<H> Build(bool ended = false)
    {
        var root = new InMemoryDatabaseRoot();
        var name = Guid.NewGuid().ToString();
        var services = new ServiceCollection()
            .AddDbContext<ApplicationDbContext>(o => o.UseInMemoryDatabase(name, root))
            .BuildServiceProvider();
        var db = services.CreateScope().ServiceProvider.GetRequiredService<ApplicationDbContext>();

        var org = new Organization { Id = Guid.NewGuid(), Name = "Acme", Slug = "acme" };
        var session = new SupportSession
        {
            Id = Guid.NewGuid(), OrgId = org.Id, SuperAdminUserId = "admin-1",
            ExpiresAt = DateTime.UtcNow.AddHours(1), EndedAt = ended ? DateTime.UtcNow : null,
        };
        db.Organizations.Add(org);
        db.SupportSessions.Add(session);
        await db.SaveChangesAsync();
        return new H { Services = services, Db = db, OrgId = org.Id, SessionId = session.Id };
    }

    private static async Task<HttpContext> Run(H h, string method, string path, Guid? sessionId,
        Func<HttpContext, Task>? next = null)
    {
        var claims = new List<Claim> { new("role", "OrgAdmin") };
        if (sessionId is { } id) claims.Add(new Claim(SuperAdminService.ClaimSupportSessionId, id.ToString()));
        var ctx = new DefaultHttpContext
        {
            User = new ClaimsPrincipal(new ClaimsIdentity(claims, "test")),
            RequestServices = h.Services,
        };
        ctx.Request.Method = method;
        ctx.Request.Path   = path;
        ctx.Response.Body  = new MemoryStream();

        var mw = new SupportAuditMiddleware(c =>
        {
            h.NextCalled = true;
            if (next is not null) return next(c);
            c.Response.StatusCode = 200;
            return Task.CompletedTask;
        });
        await mw.InvokeAsync(ctx, h.Db, h.Services.GetRequiredService<IServiceScopeFactory>(),
            NullLogger<SupportAuditMiddleware>.Instance);
        return ctx;
    }

    private static List<SupportAction> Actions(H h)
    {
        using var scope = h.Services.CreateScope();
        return scope.ServiceProvider.GetRequiredService<ApplicationDbContext>().SupportActions.AsNoTracking().ToList();
    }

    [Fact]
    public async Task Ordinary_tokens_pass_straight_through_unrecorded()
    {
        var h = await Build();
        await Run(h, "POST", "/api/v1/events", sessionId: null);
        Assert.True(h.NextCalled);
        Assert.Empty(Actions(h));
    }

    [Fact]
    public async Task A_write_in_a_live_session_is_recorded_with_its_status()
    {
        var h = await Build();
        await Run(h, "PATCH", "/api/v1/events/123", h.SessionId, c => { c.Response.StatusCode = 204; return Task.CompletedTask; });

        var a = Assert.Single(Actions(h));
        Assert.Equal(("request", "PATCH", "/api/v1/events/123", 204), (a.Action, a.Method, a.Path, a.StatusCode));
        Assert.Equal((h.SessionId, h.OrgId, "admin-1"), (a.SessionId!.Value, a.OrgId, a.SuperAdminUserId));
    }

    [Fact]
    public async Task Reads_and_hub_negotiation_are_not_recorded()
    {
        var h = await Build();
        await Run(h, "GET", "/api/v1/events", h.SessionId);
        await Run(h, "POST", "/hubs/tournament/negotiate", h.SessionId);
        Assert.Empty(Actions(h));
    }

    [Fact]
    public async Task A_thrown_write_is_still_recorded_and_the_error_still_propagates()
    {
        var h = await Build();
        await Assert.ThrowsAsync<ValidationException>(() =>
            Run(h, "POST", "/api/v1/events", h.SessionId, _ => throw new ValidationException("bad")));

        Assert.Null(Assert.Single(Actions(h)).StatusCode);
    }

    [Theory]
    [InlineData(true)]   // ended by the Super Admin
    [InlineData(false)]  // never existed (or its org was deleted)
    public async Task An_ended_or_unknown_session_gets_401_and_never_reaches_the_endpoint(bool ended)
    {
        var h = await Build(ended);
        var ctx = await Run(h, "GET", "/api/v1/events", ended ? h.SessionId : Guid.NewGuid());

        Assert.Equal(401, ctx.Response.StatusCode);
        Assert.False(h.NextCalled);
        ctx.Response.Body.Position = 0;
        Assert.Contains("SUPPORT_SESSION_ENDED", await new StreamReader(ctx.Response.Body).ReadToEndAsync());
    }
}
