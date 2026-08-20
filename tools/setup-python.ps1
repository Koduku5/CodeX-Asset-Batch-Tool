[CmdletBinding()]
param(
    [string]$PythonExecutable
)

$ErrorActionPreference = 'Stop'
$sourceRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$venvRoot = Join-Path $sourceRoot '.venv'
$venvPython = Join-Path $venvRoot 'Scripts\python.exe'

if (-not (Test-Path -LiteralPath $venvPython -PathType Leaf)) {
    if ([string]::IsNullOrWhiteSpace($PythonExecutable)) {
        $pyLauncher = Get-Command py.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($pyLauncher) {
            & $pyLauncher.Source -3.12 -m venv $venvRoot
        } else {
            $candidate = Get-Command python.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
            if (-not $candidate) {
                throw 'Python 3.12 was not found. Pass -PythonExecutable with an absolute Python 3.12 path.'
            }
            $PythonExecutable = $candidate.Source
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($PythonExecutable)) {
        if (-not [IO.Path]::IsPathRooted($PythonExecutable) -or -not (Test-Path -LiteralPath $PythonExecutable -PathType Leaf)) {
            throw "-PythonExecutable must point to an existing absolute python.exe: $PythonExecutable"
        }
        & $PythonExecutable -m venv $venvRoot
    }
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $venvPython -PathType Leaf)) {
        throw 'Failed to create the project .venv with Python 3.12.'
    }
}

$versionText = (& $venvPython -c 'import sys; print(sys.version.split()[0])').Trim()
if ($LASTEXITCODE -ne 0 -or [version]$versionText -lt [version]'3.12') {
    throw "The project .venv must use Python 3.12 or later; found $versionText"
}

& $venvPython -m pip install --disable-pip-version-check -r (Join-Path $sourceRoot 'requirements.txt')
if ($LASTEXITCODE -ne 0) { throw "Python dependency installation failed with exit code $LASTEXITCODE" }

& $venvPython -I (Join-Path $sourceRoot 'tools\check-python-environment.py') --include-experiments
if ($LASTEXITCODE -ne 0) { throw "Python environment verification failed with exit code $LASTEXITCODE" }

Write-Host "PYTHON_ENVIRONMENT_READY=$venvPython"
