using System.Reflection;
using GolfFundraiserPro.Api.Features.Scores;
using Xunit;

namespace WebAPI.Tests.Security;

/// <summary>
/// A phone's device ID lets it rejoin without an email code (EA9), so it only
/// ever travels from the phone to the server. Requests may carry it; nothing
/// the API sends back may.
/// </summary>
public class DeviceIdExposureTests
{
    [Fact]
    public void No_response_model_carries_a_device_id()
    {
        var models = typeof(ScoreResponse).Assembly.GetTypes()
            .Where(t => t.Namespace?.Contains(".Features.") == true && !t.Name.EndsWith("Request"))
            .ToList();
        Assert.Contains(typeof(ScoreResponse), models);

        var exposed = models
            .SelectMany(t => t.GetProperties(BindingFlags.Public | BindingFlags.Instance)
                .Where(p => p.Name.EndsWith("DeviceId"))
                .Select(p => $"{t.Name}.{p.Name}"));

        Assert.Empty(exposed);
    }
}
