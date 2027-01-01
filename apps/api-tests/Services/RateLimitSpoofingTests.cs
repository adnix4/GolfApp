using System.Net;
using GolfFundraiserPro.Api.Common;
using GolfFundraiserPro.Api.Common.Extensions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Xunit;

namespace WebAPI.Tests.Services;

/// <summary>
/// EA2 over real HTTP: the API's own "auth" policy (20/min per IP) on a loopback
/// server, called with a different X-Forwarded-For each time.
/// </summary>
public class RateLimitSpoofingTests
{
    private const int AuthLimit = 20;

    private static async Task<List<HttpStatusCode>> CallAsync(
        bool trustProxy, int count, Func<int, string> forwardedFor)
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddGfpRateLimiting();

        await using var app = builder.Build();
        if (trustProxy) app.UseForwardedHeaders(TrustedProxy.CreateOptions());
        app.UseRouting();
        app.UseRateLimiter();
        app.MapGet("/login", () => "ok").RequireRateLimiting("auth");
        await app.StartAsync();

        var address = app.Services.GetRequiredService<IServer>()
            .Features.Get<IServerAddressesFeature>()!.Addresses.First();
        using var client = new HttpClient { BaseAddress = new Uri(address) };

        var statuses = new List<HttpStatusCode>();
        for (var i = 0; i < count; i++)
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, "/login");
            request.Headers.TryAddWithoutValidation("X-Forwarded-For", forwardedFor(i));
            using var response = await client.SendAsync(request);
            statuses.Add(response.StatusCode);
        }
        return statuses;
    }

    [Fact]
    public async Task Rotating_the_header_does_not_escape_the_limit_when_exposed_directly()
    {
        var statuses = await CallAsync(trustProxy: false, AuthLimit + 5, i => $"198.51.100.{i + 1}");
        Assert.Contains(HttpStatusCode.TooManyRequests, statuses);
    }

    [Fact]
    public async Task Rotating_the_header_does_not_escape_the_limit_behind_a_proxy()
    {
        // nginx appends the real client to whatever the caller sent.
        var statuses = await CallAsync(trustProxy: true, AuthLimit + 5, i => $"198.51.100.{i + 1}, 203.0.113.7");
        Assert.Contains(HttpStatusCode.TooManyRequests, statuses);
    }

    [Fact]
    public async Task Different_clients_behind_the_proxy_keep_their_own_buckets()
    {
        var statuses = await CallAsync(trustProxy: true, AuthLimit + 5, i => $"203.0.113.{i + 1}");
        Assert.All(statuses, s => Assert.Equal(HttpStatusCode.OK, s));
    }
}
