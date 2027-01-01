namespace GolfFundraiserPro.Api.Common.Middleware;

/// <summary>
/// Security headers on every response (EA8), errors included: they are added as
/// the response starts, so clearing it for an error does not drop them. HSTS is
/// separate (UseHsts in Program.cs).
/// </summary>
public class SecurityHeadersMiddleware
{
    /// <summary>The API returns data, never pages: nothing may run, load or be framed.</summary>
    internal const string ApiPolicy = "default-src 'none'; frame-ancestors 'none'";

    /// <summary>
    /// Uploaded logos may be SVG, which can carry scripts when opened directly.
    /// Scripts stay blocked; the image's own styles and embedded pictures work.
    /// </summary>
    internal const string UploadPolicy =
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox; frame-ancestors 'none'";

    private readonly RequestDelegate _next;
    private readonly bool _isDevelopment;

    public SecurityHeadersMiddleware(RequestDelegate next, IWebHostEnvironment env)
    {
        _next = next;
        _isDevelopment = env.IsDevelopment();
    }

    public Task InvokeAsync(HttpContext context)
    {
        context.Response.OnStarting(() =>
        {
            var headers = context.Response.Headers;
            headers.XContentTypeOptions = "nosniff";
            headers.XFrameOptions       = "DENY";
            headers["Referrer-Policy"]  = "no-referrer";
            if (PolicyFor(context.Request.Path) is { } policy)
                headers.ContentSecurityPolicy = policy;
            return Task.CompletedTask;
        });
        return _next(context);
    }

    private string? PolicyFor(PathString path)
    {
        // Swagger UI and the Hangfire dashboard are real pages, mapped only in Development.
        if (_isDevelopment && (path.StartsWithSegments("/swagger") || path.StartsWithSegments("/hangfire")))
            return null;
        return path.StartsWithSegments("/uploads") ? UploadPolicy : ApiPolicy;
    }
}
