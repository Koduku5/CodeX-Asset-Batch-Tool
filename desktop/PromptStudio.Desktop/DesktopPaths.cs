using System.IO;
using System.Text.Json;

namespace KA.PromptStudio.Desktop;

internal sealed record DesktopPaths(
    string NodeExecutable,
    string PythonExecutable,
    string NodeModulesRoot,
    string SidecarEntry,
    string SoftwareRoot,
    string EngineRoot,
    string WebViewDataRoot)
{
    private const string EngineDirectoryName = "engine";

    public static DesktopPaths Resolve()
    {
        var packagedRuntimeRoot = Path.Combine(AppContext.BaseDirectory, "runtime");
        var packagedRuntimeManifest = Path.Combine(packagedRuntimeRoot, "runtime-manifest.json");
        var releaseManifest = Path.Combine(AppContext.BaseDirectory, "release-manifest.json");
        var usesPackagedRuntime = File.Exists(packagedRuntimeManifest)
            || Directory.Exists(packagedRuntimeRoot)
            || File.Exists(releaseManifest);

        // A release is a single validated payload. Never combine its UI/runtime with an
        // engine or sidecar selected from a developer environment or the current directory.
        var engineRoot = usesPackagedRuntime
            ? Path.Combine(AppContext.BaseDirectory, "sidecar", EngineDirectoryName)
            : ResolveOptionalDirectory("KA_PROMPT_STUDIO_ENGINE_ROOT")
                ?? FindEngineRoot()
                ?? throw new DirectoryNotFoundException("找不到软件执行引擎。请保留程序旁边的 engine 目录，或设置 KA_PROMPT_STUDIO_ENGINE_ROOT。");
        RequireDirectory(Path.Combine(engineRoot, "assets"), "执行引擎 assets");
        RequireDirectory(Path.Combine(engineRoot, "scripts"), "执行引擎 scripts");

        var softwareRoot = ResolveOptionalDirectory("KA_PROMPT_STUDIO_DATA_ROOT")
            ?? (usesPackagedRuntime
                ? Path.TrimEndingDirectorySeparator(Path.GetFullPath(AppContext.BaseDirectory))
                : FindApplicationRoot(engineRoot));
        Directory.CreateDirectory(softwareRoot);

        var sidecarEntry = usesPackagedRuntime
            ? Path.Combine(AppContext.BaseDirectory, "sidecar", "src", "server", "desktop-entry.mjs")
            : ResolveOptionalFile("KA_PROMPT_STUDIO_SIDECAR")
                ?? FindSidecarEntry(engineRoot)
                ?? throw new FileNotFoundException("找不到 desktop-entry.mjs。请保留程序旁边的 sidecar 目录，或设置 KA_PROMPT_STUDIO_SIDECAR。");
        if (!File.Exists(sidecarEntry))
            throw new FileNotFoundException("找不到 desktop-entry.mjs。发行包必须使用程序目录内的完整 sidecar。", sidecarEntry);
        var packagedNodeExecutable = Path.Combine(AppContext.BaseDirectory, "runtime", "node", "node.exe");
        string nodeExecutable;
        string pythonExecutable;
        string nodeModulesRoot;
        if (usesPackagedRuntime)
        {
            // An installed release is hermetic: developer overrides cannot silently replace
            // one member of the validated runtime set with a PATH or cache dependency.
            VerifyPackagedRuntimeManifest();
            if (!File.Exists(packagedNodeExecutable))
                throw new FileNotFoundException(
                    "发行包运行时合同不完整：缺少 runtime/node/node.exe。",
                    packagedNodeExecutable);
            nodeExecutable = packagedNodeExecutable;
            pythonExecutable = FindPythonExecutable(requirePackagedRuntime: true)!;
            nodeModulesRoot = FindNodeModulesRoot(requirePackagedRuntime: true)!;
        }
        else
        {
            nodeExecutable = ResolveOptionalFile("KA_PROMPT_STUDIO_NODE")
                ?? FindNodeExecutable()
                ?? throw new FileNotFoundException("找不到 Node.js 运行时。发行包应在 runtime/node/node.exe 内附带运行时。");
            pythonExecutable = ResolveOptionalFile("KA_PROMPT_STUDIO_PYTHON")
                ?? FindPythonExecutable(requirePackagedRuntime: false, softwareRoot)
                ?? throw new FileNotFoundException("找不到 Python 运行时。请设置 KA_PROMPT_STUDIO_PYTHON，或使用包含 runtime/python/python.exe 的完整发行包。");
            nodeModulesRoot = ResolveOptionalDirectory("KA_PROMPT_STUDIO_NODE_MODULES")
                ?? FindNodeModulesRoot(requirePackagedRuntime: false)
                ?? throw new DirectoryNotFoundException("找不到 @oai/artifact-tool 模块目录。请设置 KA_PROMPT_STUDIO_NODE_MODULES，或使用完整发行包。");
        }

        var webViewDataRoot = Path.Combine(softwareRoot, ".local", "desktop", "WebView2");
        Directory.CreateDirectory(webViewDataRoot);
        return new DesktopPaths(nodeExecutable, pythonExecutable, nodeModulesRoot, sidecarEntry, softwareRoot, engineRoot, webViewDataRoot);
    }

    private static string FindApplicationRoot(string engineRoot)
    {
        for (var cursor = new DirectoryInfo(AppContext.BaseDirectory); cursor is not null; cursor = cursor.Parent)
        {
            var sourceEngine = Path.Combine(cursor.FullName, EngineDirectoryName);
            var sourceServer = Path.Combine(cursor.FullName, "src", "server");
            var sourceDesktopProject = Path.Combine(
                cursor.FullName,
                "desktop",
                "PromptStudio.Desktop",
                "PromptStudio.Desktop.csproj");
            if (Directory.Exists(sourceEngine)
                && Directory.Exists(sourceServer)
                && File.Exists(sourceDesktopProject)
                && File.Exists(Path.Combine(cursor.FullName, "package.json")))
            {
                return cursor.FullName;
            }
        }

        var installedEngine = Path.Combine(AppContext.BaseDirectory, "sidecar", EngineDirectoryName);
        if (Directory.Exists(installedEngine) && SamePath(engineRoot, installedEngine))
        {
            return Path.TrimEndingDirectorySeparator(Path.GetFullPath(AppContext.BaseDirectory));
        }

        foreach (var start in SearchStarts())
        {
            for (var cursor = new DirectoryInfo(start); cursor is not null; cursor = cursor.Parent)
            {
                var candidateEngine = Path.Combine(cursor.FullName, EngineDirectoryName);
                var packageFile = Path.Combine(cursor.FullName, "package.json");
                if (Directory.Exists(candidateEngine)
                    && File.Exists(packageFile)
                    && SamePath(engineRoot, candidateEngine))
                {
                    return cursor.FullName;
                }
            }
        }
        return Path.TrimEndingDirectorySeparator(Path.GetFullPath(AppContext.BaseDirectory));
    }

    private static string? ResolveOptionalDirectory(string variable)
    {
        var value = Environment.GetEnvironmentVariable(variable);
        if (string.IsNullOrWhiteSpace(value)) return null;
        var full = Path.GetFullPath(value);
        RequireDirectory(full, variable);
        return full;
    }

    private static string? ResolveOptionalFile(string variable)
    {
        var value = Environment.GetEnvironmentVariable(variable);
        if (string.IsNullOrWhiteSpace(value)) return null;
        var full = Path.GetFullPath(value);
        if (!File.Exists(full)) throw new FileNotFoundException($"{variable} 指向的文件不存在。", full);
        return full;
    }

    private static string? FindEngineRoot()
    {
        foreach (var start in SearchStarts())
        {
            for (var cursor = new DirectoryInfo(start); cursor is not null; cursor = cursor.Parent)
            {
                var direct = Path.Combine(cursor.FullName, EngineDirectoryName);
                if (Directory.Exists(direct)) return direct;
                var sidecarEmbedded = Path.Combine(cursor.FullName, "sidecar", EngineDirectoryName);
                if (Directory.Exists(sidecarEmbedded)) return sidecarEmbedded;
                if (string.Equals(cursor.Name, EngineDirectoryName, StringComparison.OrdinalIgnoreCase)) return cursor.FullName;
            }
        }
        return null;
    }

    private static string? FindSidecarEntry(string engineRoot)
    {
        var installed = Path.Combine(AppContext.BaseDirectory, "sidecar", "src", "server", "desktop-entry.mjs");
        var installedEngine = Path.Combine(
            AppContext.BaseDirectory,
            "sidecar",
            EngineDirectoryName);
        if (File.Exists(installed) && SamePath(engineRoot, installedEngine)) return installed;

        foreach (var start in SearchStarts())
        {
            for (var cursor = new DirectoryInfo(start); cursor is not null; cursor = cursor.Parent)
            {
                var source = Path.Combine(cursor.FullName, "src", "server", "desktop-entry.mjs");
                if (File.Exists(source)) return source;
            }
        }
        return File.Exists(installed) ? installed : null;
    }

    private static string? FindNodeExecutable()
    {
        var bundled = Path.Combine(AppContext.BaseDirectory, "runtime", "node", "node.exe");
        if (File.Exists(bundled)) return bundled;

        var path = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
        foreach (var segment in path.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            try
            {
                var candidate = Path.Combine(segment.Trim('"'), "node.exe");
                if (File.Exists(candidate)) return Path.GetFullPath(candidate);
            }
            catch (Exception) when (segment.Length > 0)
            {
                // Ignore malformed PATH entries and continue with the fixed candidates.
            }
        }
        return null;
    }

    private static string? FindPythonExecutable(bool requirePackagedRuntime, string? softwareRoot = null)
    {
        var packaged = Path.Combine(AppContext.BaseDirectory, "runtime", "python", "python.exe");
        if (File.Exists(packaged)) return packaged;
        if (requirePackagedRuntime)
            throw new FileNotFoundException("发行包运行时合同不完整：缺少 runtime/python/python.exe。", packaged);

        if (!string.IsNullOrWhiteSpace(softwareRoot))
        {
            var workspaceVenv = Path.Combine(softwareRoot, ".venv", "Scripts", "python.exe");
            if (File.Exists(workspaceVenv)) return workspaceVenv;
        }

        var profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var codexRuntime = Path.Combine(profile, ".cache", "codex-runtimes", "codex-primary-runtime", "dependencies", "python", "python.exe");
        if (File.Exists(codexRuntime)) return codexRuntime;
        return FindExecutableOnPath("python.exe", rejectWindowsAppsAlias: true);
    }

    private static void VerifyPackagedRuntimeManifest()
    {
        var manifestPath = Path.Combine(AppContext.BaseDirectory, "runtime", "runtime-manifest.json");
        if (!File.Exists(manifestPath))
            throw new FileNotFoundException("发行包运行时合同不完整：缺少 runtime/runtime-manifest.json。", manifestPath);
        try
        {
            using var manifest = JsonDocument.Parse(File.ReadAllText(manifestPath), new JsonDocumentOptions { MaxDepth = 8 });
            var root = manifest.RootElement;
            if (root.GetProperty("version").GetInt32() != 1
                || root.GetProperty("node").GetProperty("executable").GetString() != "runtime/node/node.exe"
                || root.GetProperty("python").GetProperty("executable").GetString() != "runtime/python/python.exe"
                || root.GetProperty("nodeModules").GetProperty("root").GetString() != "runtime/node/node_modules")
            {
                throw new InvalidDataException("发行包运行时 manifest 与桌面运行时合同不匹配。");
            }
        }
        catch (Exception error) when (error is JsonException or KeyNotFoundException or InvalidOperationException)
        {
            throw new InvalidDataException("发行包运行时 manifest 结构无效。", error);
        }
    }

    private static string? FindNodeModulesRoot(bool requirePackagedRuntime)
    {
        var packaged = Path.Combine(AppContext.BaseDirectory, "runtime", "node", "node_modules");
        if (File.Exists(Path.Combine(packaged, "@oai", "artifact-tool", "package.json"))) return packaged;
        if (requirePackagedRuntime)
            throw new DirectoryNotFoundException("发行包运行时合同不完整：缺少 runtime/node/node_modules/@oai/artifact-tool/package.json。");

        var profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var codexRuntime = Path.Combine(profile, ".cache", "codex-runtimes", "codex-primary-runtime", "dependencies", "node", "node_modules");
        if (File.Exists(Path.Combine(codexRuntime, "@oai", "artifact-tool", "package.json"))) return codexRuntime;
        return null;
    }

    private static string? FindExecutableOnPath(string executableName, bool rejectWindowsAppsAlias = false)
    {
        var path = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
        foreach (var segment in path.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            try
            {
                var candidate = Path.Combine(segment.Trim('"'), executableName);
                if (!File.Exists(candidate)) continue;
                var full = Path.GetFullPath(candidate);
                if (rejectWindowsAppsAlias && full.EndsWith(@"\Microsoft\WindowsApps\python.exe", StringComparison.OrdinalIgnoreCase)) continue;
                return full;
            }
            catch (Exception) when (segment.Length > 0)
            {
                // Ignore malformed PATH entries and continue with the fixed candidates.
            }
        }
        return null;
    }

    private static IEnumerable<string> SearchStarts()
    {
        yield return AppContext.BaseDirectory;
        yield return Directory.GetCurrentDirectory();
    }

    private static bool SamePath(string left, string right) => string.Equals(
        Path.TrimEndingDirectorySeparator(Path.GetFullPath(left)),
        Path.TrimEndingDirectorySeparator(Path.GetFullPath(right)),
        StringComparison.OrdinalIgnoreCase);

    private static void RequireDirectory(string path, string label)
    {
        if (!Directory.Exists(path)) throw new DirectoryNotFoundException($"{label} 不存在：{path}");
    }
}
