using Microsoft.Extensions.Configuration;
using Xunit;
using GolfFundraiserPro.Api.Common;

namespace WebAPI.Tests.Services;

/// <summary>
/// The base of every link a golfer opens. With nothing configured it used to be
/// http://localhost:3000 in any environment, so a deployed API would have
/// emailed golfers links to their own phone.
/// </summary>
public class AccountLinksTests
{
    [Theory]
    [InlineData(null, null, "https://golffundraiser.pro")]
    [InlineData("", " ", "https://golffundraiser.pro")]
    [InlineData("https://golf.example/", null, "https://golf.example")]
    [InlineData(null, "http://localhost:3000", "http://localhost:3000")]
    [InlineData("https://golf.example", "http://localhost:3000", "https://golf.example")]
    public void Web_base_url_prefers_app_base_url_and_never_defaults_to_localhost(
        string? app, string? web, string expected)
    {
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["APP_BASE_URL"] = app, ["WEB_BASE_URL"] = web })
            .Build();

        Assert.Equal(expected, AccountLinks.WebBaseUrl(config));
    }
}
