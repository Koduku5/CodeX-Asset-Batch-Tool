using System.Globalization;
using System.Numerics;
using System.Text;
using System.Text.RegularExpressions;

namespace KA.PromptStudio.Desktop;

internal readonly struct CodexSemanticVersion : IComparable<CodexSemanticVersion>
{
    private static readonly Regex Pattern = new(
        "^(?<major>0|[1-9][0-9]*)\\.(?<minor>0|[1-9][0-9]*)\\.(?<patch>0|[1-9][0-9]*)"
        + "(?:-(?<pre>[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?"
        + "(?:\\+(?<build>[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?$",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);

    private CodexSemanticVersion(
        BigInteger major,
        BigInteger minor,
        BigInteger patch,
        string[] prerelease)
    {
        Major = major;
        Minor = minor;
        Patch = patch;
        Prerelease = prerelease;
    }

    private BigInteger Major { get; }
    private BigInteger Minor { get; }
    private BigInteger Patch { get; }
    private string[] Prerelease { get; }

    public static bool TryParse(string value, out CodexSemanticVersion version)
    {
        version = default;
        if (string.IsNullOrWhiteSpace(value)
            || Encoding.UTF8.GetByteCount(value) > CodexDesktopCliDiscoveryContract.MaximumVersionUtf8Bytes)
            return false;
        var match = Pattern.Match(value);
        if (!match.Success) return false;
        var prerelease = match.Groups["pre"].Success
            ? match.Groups["pre"].Value.Split('.')
            : [];
        if (prerelease.Any(identifier =>
            identifier.Length > 1
            && identifier.All(char.IsAsciiDigit)
            && identifier[0] == '0')) return false;
        version = new CodexSemanticVersion(
            BigInteger.Parse(match.Groups["major"].Value, CultureInfo.InvariantCulture),
            BigInteger.Parse(match.Groups["minor"].Value, CultureInfo.InvariantCulture),
            BigInteger.Parse(match.Groups["patch"].Value, CultureInfo.InvariantCulture),
            prerelease);
        return true;
    }

    public int CompareTo(CodexSemanticVersion other)
    {
        var result = Major.CompareTo(other.Major);
        if (result != 0) return result;
        result = Minor.CompareTo(other.Minor);
        if (result != 0) return result;
        result = Patch.CompareTo(other.Patch);
        if (result != 0) return result;
        if (Prerelease.Length == 0) return other.Prerelease.Length == 0 ? 0 : 1;
        if (other.Prerelease.Length == 0) return -1;
        for (var index = 0; index < Math.Min(Prerelease.Length, other.Prerelease.Length); index += 1)
        {
            var left = Prerelease[index];
            var right = other.Prerelease[index];
            var leftNumeric = left.All(char.IsAsciiDigit);
            var rightNumeric = right.All(char.IsAsciiDigit);
            if (leftNumeric && rightNumeric)
            {
                result = BigInteger.Parse(left, CultureInfo.InvariantCulture)
                    .CompareTo(BigInteger.Parse(right, CultureInfo.InvariantCulture));
            }
            else if (leftNumeric != rightNumeric)
            {
                result = leftNumeric ? -1 : 1;
            }
            else
            {
                result = string.CompareOrdinal(left, right);
            }
            if (result != 0) return result;
        }
        return Prerelease.Length.CompareTo(other.Prerelease.Length);
    }
}
