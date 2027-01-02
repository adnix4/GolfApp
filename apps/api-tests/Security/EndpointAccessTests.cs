using System.Reflection;
using GolfFundraiserPro.Api.Data;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Routing;
using Xunit;

namespace WebAPI.Tests.Security;

/// <summary>
/// Who may call each endpoint, pinned in Fixtures/endpoint-access.txt (TG2).
///
/// Dropping an [Authorize], or adding an endpoint without one, changes nothing
/// anybody would notice. Here it fails until the table is changed too, so the
/// decision shows up in review. The e2e phase "Access rules" reads the same
/// table and checks that the running API behaves as it says.
/// </summary>
public class EndpointAccessTests
{
    private static readonly string Table =
        Path.Combine(AppContext.BaseDirectory, "Fixtures", "endpoint-access.txt");

    [Fact]
    public void Every_endpoint_has_the_access_written_in_the_table()
    {
        var actual   = Endpoints().OrderBy(l => l, StringComparer.Ordinal).ToList();
        var expected = File.ReadAllLines(Table)
            .Where(l => l.Length > 0 && !l.StartsWith('#'))
            .Select(l => string.Join(' ', l.Split(' ', StringSplitOptions.RemoveEmptyEntries)))
            .ToList();

        var added   = actual.Except(expected).ToList();
        var missing = expected.Except(actual).ToList();
        Assert.True(added.Count + missing.Count == 0,
            "Endpoint access changed. If that is intended, edit apps/api-tests/Fixtures/endpoint-access.txt.\n" +
            "In the code but not the table:\n  " + string.Join("\n  ", added) +
            "\nIn the table but not the code:\n  " + string.Join("\n  ", missing));
    }

    [Fact]
    public void No_endpoint_leaves_its_access_unsaid()
    {
        // Public must be written as [AllowAnonymous], never left to the default.
        var unsaid = Endpoints().Where(l => l.StartsWith("UNSAID")).ToList();
        Assert.True(unsaid.Count == 0, string.Join("\n", unsaid));
    }

    private static IEnumerable<string> Endpoints()
    {
        var controllers = typeof(ApplicationDbContext).Assembly.GetTypes()
            .Where(t => !t.IsAbstract && typeof(ControllerBase).IsAssignableFrom(t));
        foreach (var controller in controllers)
        {
            var prefix = controller.GetCustomAttribute<RouteAttribute>()?.Template ?? "";
            var actions = controller
                .GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly);
            foreach (var action in actions)
                foreach (var http in action.GetCustomAttributes<HttpMethodAttribute>())
                    foreach (var verb in http.HttpMethods)
                        yield return $"{Access(controller, action)} {verb} {Route(prefix, http.Template)}";
        }
    }

    private static string Access(Type controller, MethodInfo action)
    {
        // The framework's own rule: AllowAnonymous anywhere beats every Authorize.
        if (action.IsDefined(typeof(AllowAnonymousAttribute), true) ||
            controller.IsDefined(typeof(AllowAnonymousAttribute), true)) return "Public";

        var rules = controller.GetCustomAttributes<AuthorizeAttribute>(true)
            .Concat(action.GetCustomAttributes<AuthorizeAttribute>(true))
            .Select(a => a.Policy ?? a.Roles ?? "SignedIn")
            .Distinct().ToList();
        // [Authorize] next to a named rule adds nothing.
        if (rules.Count > 1) rules.Remove("SignedIn");
        return rules.Count == 0 ? "UNSAID" : string.Join('+', rules);
    }

    private static string Route(string prefix, string? template) =>
        "/" + (template is null ? prefix
             : template.StartsWith('/') || prefix.Length == 0 ? template.TrimStart('/')
             : $"{prefix}/{template}").TrimStart('~', '/');
}
