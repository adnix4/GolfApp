using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Xunit;
using GolfFundraiserPro.Api.Common.Middleware;

namespace WebAPI.Tests.Middleware;

/// <summary>EA8 over real HTTP, in the same order Program.cs uses.</summary>
public class SecurityHeadersMiddlewareTests
{
    private static async Task<HttpResponseMessage> GetAsync(string path, string environment = "Production")
    {
        var builder = WebApplication.CreateSlimBuilder(new WebApplicationOptions { EnvironmentName = environment });
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");

        await using var app = builder.Build();
        app.UseMiddleware<SecurityHeadersMiddleware>();
        app.UseMiddleware<ExceptionHandlingMiddleware>();
        app.MapGet("/ok", () => "ok");
        app.MapGet("/boom", string () => throw new InvalidOperationException("boom"));
        app.MapGet("/uploads/logo.svg", () => "<svg/>");
        app.MapGet("/swagger/index.html", () => "docs");
        await app.StartAsync();

        var address = app.Services.GetRequiredService<IServer>()
            .Features.Get<IServerAddressesFeature>()!.Addresses.First();
        using var client = new HttpClient { BaseAddress = new Uri(address) };
        return await client.GetAsync(path);
    }

    private static string? Header(HttpResponseMessage response, string name) =>
        response.Headers.TryGetValues(name, out var values) ? string.Join(",", values) : null;

    [Theory]
    [InlineData("/ok")]
    [InlineData("/missing")]
    [InlineData("/boom")]
    public async Task Every_response_carries_them_errors_included(string path)
    {
        using var response = await GetAsync(path);

        Assert.Equal("nosniff", Header(response, "X-Content-Type-Options"));
        Assert.Equal("DENY", Header(response, "X-Frame-Options"));
        Assert.Equal("no-referrer", Header(response, "Referrer-Policy"));
        Assert.Equal(SecurityHeadersMiddleware.ApiPolicy, Header(response, "Content-Security-Policy"));
    }

    [Fact]
    public async Task An_uploaded_svg_opened_directly_cannot_run_scripts()
    {
        using var response = await GetAsync("/uploads/logo.svg");
        var policy = Header(response, "Content-Security-Policy");

        Assert.Contains("default-src 'none'", policy);
        Assert.Contains("sandbox", policy);
        Assert.DoesNotContain("script-src", policy);
    }

    [Fact]
    public async Task Swagger_is_left_usable_in_development_only()
    {
        using var dev  = await GetAsync("/swagger/index.html", "Development");
        using var prod = await GetAsync("/swagger/index.html");

        Assert.Null(Header(dev, "Content-Security-Policy"));
        Assert.Equal("nosniff", Header(dev, "X-Content-Type-Options"));
        Assert.NotNull(Header(prod, "Content-Security-Policy"));
    }
}
