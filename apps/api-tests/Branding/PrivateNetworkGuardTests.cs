using System.Net;
using System.Net.Sockets;
using System.Text;
using Xunit;
using GolfFundraiserPro.Api.Features.Events.Branding;

namespace WebAPI.Tests.Branding;

/// <summary>
/// SSRF guard is security-critical: it decides whether the brand-extraction
/// fetcher may connect to a resolved address. Every internal range must stay
/// blocked; ordinary public addresses must stay reachable.
/// </summary>
public class PrivateNetworkGuardTests
{
    [Theory]
    // loopback
    [InlineData("127.0.0.1")]
    [InlineData("127.5.5.5")]
    [InlineData("::1")]
    // RFC1918 private
    [InlineData("10.0.0.1")]
    [InlineData("10.255.255.255")]
    [InlineData("172.16.0.1")]
    [InlineData("172.31.255.255")]
    [InlineData("192.168.0.1")]
    // link-local + the cloud-metadata endpoint
    [InlineData("169.254.0.1")]
    [InlineData("169.254.169.254")]
    [InlineData("fe80::1")]
    // unique-local IPv6, unspecified, multicast, broadcast
    [InlineData("fc00::1")]
    [InlineData("fd12:3456:789a::1")]
    [InlineData("0.0.0.0")]
    [InlineData("::")]
    [InlineData("224.0.0.1")]
    [InlineData("239.1.2.3")]
    [InlineData("ff02::1")]
    [InlineData("255.255.255.255")]
    // CGNAT 100.64.0.0/10
    [InlineData("100.64.0.1")]
    [InlineData("100.127.255.255")]
    // IPv4-mapped IPv6 that resolves to an internal v4 address
    [InlineData("::ffff:10.0.0.1")]
    [InlineData("::ffff:127.0.0.1")]
    // The same, inside the other IPv6 forms that carry an IPv4 address (TG8)
    [InlineData("64:ff9b::a9fe:a9fe")]   // NAT64 of 169.254.169.254
    [InlineData("64:ff9b:1::a00:1")]     // local-use NAT64
    [InlineData("2002:7f00:1::")]        // 6to4 of 127.0.0.1
    [InlineData("::10.0.0.1")]           // IPv4-compatible
    // Reserved for protocols and benchmarking
    [InlineData("192.0.0.170")]
    [InlineData("198.18.0.1")]
    [InlineData("198.19.255.255")]
    public void IsBlocked_blocks_internal_addresses(string ip)
    {
        Assert.True(PrivateNetworkGuard.IsBlocked(IPAddress.Parse(ip)), $"{ip} should be blocked");
    }

    [Theory]
    [InlineData("8.8.8.8")]
    [InlineData("1.1.1.1")]
    [InlineData("93.184.216.34")]        // example.com
    [InlineData("172.15.255.255")]       // just below the 172.16/12 private block
    [InlineData("172.32.0.1")]           // just above it
    [InlineData("192.167.255.255")]      // just below 192.168/16
    [InlineData("100.63.255.255")]       // just below CGNAT
    [InlineData("100.128.0.1")]          // just above CGNAT
    [InlineData("2606:4700:4700::1111")] // Cloudflare DNS (v6)
    [InlineData("2001:4860:4860::8888")] // Google DNS (v6)
    [InlineData("64:ff9b::808:808")]     // NAT64 of 8.8.8.8
    [InlineData("2002:808:808::")]       // 6to4 of 8.8.8.8
    [InlineData("192.0.1.1")]            // just above 192.0.0/24
    [InlineData("198.17.255.255")]       // just below 198.18/15
    [InlineData("198.20.0.0")]           // just above it
    public void IsBlocked_allows_public_addresses(string ip)
    {
        Assert.False(PrivateNetworkGuard.IsBlocked(IPAddress.Parse(ip)), $"{ip} should be allowed");
    }

    // ── at the socket (TG8) ───────────────────────────────────────────────────
    // A page on this computer that must never be reached, by any spelling.

    private static async Task<(int Port, Func<int> Hits, IDisposable Stop)> ListenAsync(Func<string> reply)
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var hits = 0;
        _ = Task.Run(async () =>
        {
            try
            {
                while (true)
                {
                    using var client = await listener.AcceptTcpClientAsync();
                    Interlocked.Increment(ref hits);
                    var stream = client.GetStream();
                    _ = await stream.ReadAsync(new byte[4096]);
                    await stream.WriteAsync(Encoding.ASCII.GetBytes(reply()));
                }
            }
            catch (Exception) { /* stopped */ }
        });
        await Task.Yield();
        return (((IPEndPoint)listener.LocalEndpoint).Port, () => hits, listener);
    }

    private const string Secret = "HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nsecret";

    [Theory]
    [InlineData("127.0.0.1")]
    [InlineData("localhost")]
    [InlineData("2130706433")]          // 127.0.0.1 as one number
    [InlineData("0x7f.1")]
    [InlineData("[::ffff:127.0.0.1]")]
    public async Task A_page_on_this_computer_is_refused_before_connecting(string host)
    {
        var (port, hits, stop) = await ListenAsync(() => Secret);
        using var _ = stop;
        using var http = new HttpClient(new SocketsHttpHandler { ConnectCallback = PrivateNetworkGuard.GuardedConnectAsync });

        await Assert.ThrowsAsync<HttpRequestException>(() => http.GetStringAsync($"http://{host}:{port}/"));
        Assert.Equal(0, hits());

        using var open = new HttpClient();                              // the page itself does answer
        Assert.Equal("secret", await open.GetStringAsync($"http://127.0.0.1:{port}/"));
    }

    [Fact]
    public async Task A_public_site_cannot_redirect_the_fetch_inside()
    {
        var (inside, insideHits, stopInside) = await ListenAsync(() => Secret);
        using var _1 = stopInside;
        var (outside, outsideHits, stopOutside) = await ListenAsync(() =>
            $"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{inside}/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        using var _2 = stopOutside;
        // "public.test" stands in for a site on the internet; every other hop is the guard's.
        using var http = new HttpClient(new SocketsHttpHandler
        {
            ConnectCallback = async (context, ct) =>
            {
                if (context.DnsEndPoint.Host != "public.test") return await PrivateNetworkGuard.GuardedConnectAsync(context, ct);
                var client = new TcpClient();
                await client.ConnectAsync(IPAddress.Loopback, outside, ct);
                return client.GetStream();
            },
        });

        await Assert.ThrowsAsync<HttpRequestException>(() => http.GetStringAsync("http://public.test/logo.png"));
        Assert.Equal((1, 0), (outsideHits(), insideHits()));
    }
}
