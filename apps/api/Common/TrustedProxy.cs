using Microsoft.AspNetCore.HttpOverrides;

namespace GolfFundraiserPro.Api.Common;

/// <summary>
/// Forwarded-header settings for a deployment behind ONE reverse proxy or
/// platform load balancer (TRUST_FORWARDED_HEADERS=true).
/// </summary>
internal static class TrustedProxy
{
    /// <summary>
    /// ForwardLimit stays at its default of 1: only the last X-Forwarded-For
    /// entry is used, which is the one our own proxy wrote. Anything before it
    /// came from the caller. With two proxies in front (a CDN and a load
    /// balancer) every client would look like the first proxy, so the limit
    /// must be raised to match the hop count.
    /// </summary>
    internal static ForwardedHeadersOptions CreateOptions()
    {
        var options = new ForwardedHeadersOptions
        {
            ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto,
        };
        // The platform proxy's address isn't knowable ahead of time on PaaS, so
        // clear the loopback-only defaults; the opt-in flag IS the trust
        // decision. (Collection-initializer syntax would ADD, not clear.)
        options.KnownIPNetworks.Clear();
        options.KnownProxies.Clear();
        return options;
    }
}
