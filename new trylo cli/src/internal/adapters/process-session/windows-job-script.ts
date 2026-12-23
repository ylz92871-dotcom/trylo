/** In-memory Win32 bindings keep the same launcher usable inside ConPTY, where
 * CodeDOM's compiler subprocess can fail with ERROR_PRIVILEGE_NOT_HELD.
 * Job membership is assigned atomically by CreateProcess through JOB_LIST.
 * https://learn.microsoft.com/windows/win32/procthread/job-objects
 */
export const WINDOWS_JOB_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$spec = $env:TRYLO_PROCESS_JOB_SPEC | ConvertFrom-Json

$assemblyName = [Reflection.AssemblyName]::new('TryloProcessJob')
$assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly($assemblyName, [Reflection.Emit.AssemblyBuilderAccess]::Run)
$module = $assembly.DefineDynamicModule('Kernel32')
$builder = $module.DefineType('TryloKernel32', [Reflection.TypeAttributes]::Public)
function Add-NativeMethod([string]$name, [Type]$result, [Type[]]$parameters) {
    $method = $builder.DefinePInvokeMethod($name, 'kernel32.dll',
        [Reflection.MethodAttributes]'Public, Static, PinvokeImpl',
        [Reflection.CallingConventions]::Standard, $result, $parameters,
        [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Unicode)
    $method.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)
}
Add-NativeMethod 'CreateJobObjectW' ([IntPtr]) @([IntPtr], [string])
Add-NativeMethod 'SetInformationJobObject' ([bool]) @([IntPtr], [int], [IntPtr], [uint32])
Add-NativeMethod 'InitializeProcThreadAttributeList' ([bool]) @([IntPtr], [int], [int], [IntPtr].MakeByRefType())
Add-NativeMethod 'UpdateProcThreadAttribute' ([bool]) @([IntPtr], [uint32], [IntPtr], [IntPtr], [IntPtr], [IntPtr], [IntPtr])
Add-NativeMethod 'DeleteProcThreadAttributeList' ([void]) @([IntPtr])
Add-NativeMethod 'CreateProcessW' ([bool]) @([string], [Text.StringBuilder], [IntPtr], [IntPtr], [bool], [uint32], [IntPtr], [string], [IntPtr], [IntPtr])
Add-NativeMethod 'WaitForSingleObject' ([uint32]) @([IntPtr], [uint32])
Add-NativeMethod 'GetExitCodeProcess' ([bool]) @([IntPtr], [uint32].MakeByRefType())
Add-NativeMethod 'GetStdHandle' ([IntPtr]) @([int])
Add-NativeMethod 'GetLastError' ([uint32]) @()
Add-NativeMethod 'CloseHandle' ([bool]) @([IntPtr])
$native = $builder.CreateType()

function New-ZeroBuffer([int]$length) {
    $memory = [Runtime.InteropServices.Marshal]::AllocHGlobal($length)
    [Runtime.InteropServices.Marshal]::Copy([byte[]]::new($length), 0, $memory, $length)
    return $memory
}
function Quote-Argument([string]$value) {
    if ($value.Length -gt 0 -and $value -notmatch '[\s"]') { return $value }
    $quoted = [Text.StringBuilder]::new('"')
    $slashes = 0
    foreach ($character in $value.ToCharArray()) {
        if ($character -eq '\') { $slashes++; continue }
        if ($character -eq '"') { [void]$quoted.Append(('\' * ($slashes * 2 + 1))) }
        else { [void]$quoted.Append(('\' * $slashes)) }
        [void]$quoted.Append($character)
        $slashes = 0
    }
    [void]$quoted.Append(('\' * ($slashes * 2))).Append('"')
    return $quoted.ToString()
}

# Native structure layouts, including alignment padding on each pointer width.
# STARTUPINFOEXW = STARTUPINFOW followed by lpAttributeList.
if ([IntPtr]::Size -eq 8) {
    $layout = @{ limitsSize = 144; startupSize = 112; flags = 60; input = 80; output = 88; error = 96; attributes = 104; processSize = 24 }
} else {
    $layout = @{ limitsSize = 112; startupSize = 72; flags = 44; input = 56; output = 60; error = 64; attributes = 68; processSize = 16 }
}
$job = [IntPtr]::Zero
$limits = [IntPtr]::Zero
$attributes = [IntPtr]::Zero
$jobList = [IntPtr]::Zero
$startup = [IntPtr]::Zero
$process = [IntPtr]::Zero
$environment = [IntPtr]::Zero
$attributesInitialized = $false
$exitCode = 1
try {
    $job = $native::CreateJobObjectW([IntPtr]::Zero, [NullString]::Value)
    if ($job -eq [IntPtr]::Zero) { throw 'CreateJobObject failed' }
    $limits = New-ZeroBuffer $layout.limitsSize
    [Runtime.InteropServices.Marshal]::WriteInt32($limits, 16, 0x2000) # KILL_ON_JOB_CLOSE
    if (!$native::SetInformationJobObject($job, 9, $limits, $layout.limitsSize)) { throw 'SetInformationJobObject failed' }

    $size = [IntPtr]::Zero
    [void]$native::InitializeProcThreadAttributeList([IntPtr]::Zero, 1, 0, [ref]$size)
    $attributes = New-ZeroBuffer $size.ToInt32()
    if (!$native::InitializeProcThreadAttributeList($attributes, 1, 0, [ref]$size)) { throw 'InitializeProcThreadAttributeList failed' }
    $attributesInitialized = $true
    $jobList = New-ZeroBuffer ([IntPtr]::Size)
    [Runtime.InteropServices.Marshal]::WriteIntPtr($jobList, $job)
    # PROC_THREAD_ATTRIBUTE_JOB_LIST closes the create/assign crash window.
    if (!$native::UpdateProcThreadAttribute($attributes, 0, [IntPtr]0x2000D, $jobList, [IntPtr]([IntPtr]::Size), [IntPtr]::Zero, [IntPtr]::Zero)) {
        throw 'UpdateProcThreadAttribute JOB_LIST failed'
    }

    $line = [Text.StringBuilder]::new((Quote-Argument $spec.command))
    foreach ($argument in $spec.args) {
        [void]$line.Append(' ')
        if ($spec.verbatim) { [void]$line.Append([string]$argument) }
        else { [void]$line.Append((Quote-Argument $argument)) }
    }
    $startup = New-ZeroBuffer $layout.startupSize
    [Runtime.InteropServices.Marshal]::WriteInt32($startup, 0, $layout.startupSize)
    [Runtime.InteropServices.Marshal]::WriteInt32($startup, $layout.flags, 0x100) # STARTF_USESTDHANDLES
    [Runtime.InteropServices.Marshal]::WriteIntPtr($startup, $layout.input, $native::GetStdHandle(-10))
    [Runtime.InteropServices.Marshal]::WriteIntPtr($startup, $layout.output, $native::GetStdHandle(-11))
    [Runtime.InteropServices.Marshal]::WriteIntPtr($startup, $layout.error, $native::GetStdHandle(-12))
    [Runtime.InteropServices.Marshal]::WriteIntPtr($startup, $layout.attributes, $attributes)
    $process = New-ZeroBuffer $layout.processSize
    # libuv supplies required OS defaults even for an empty caller environment.
    # Retain those defaults and undo the launcher's environment mutations.
    $targetEnvironment = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in [Environment]::GetEnvironmentVariables().GetEnumerator()) {
        $targetEnvironment[$entry.Key] = $entry.Value
    }
    [void]$targetEnvironment.Remove('PSModulePath')
    [void]$targetEnvironment.Remove('TRYLO_PROCESS_JOB_SPEC')
    foreach ($entry in $spec.environment.Split([char]0)) {
        if ($entry.Length -eq 0) { continue }
        $separator = $entry.IndexOf('=', 1)
        $targetEnvironment[$entry.Substring(0, $separator)] = $entry.Substring($separator + 1)
    }
    $names = [string[]]@($targetEnvironment.Keys)
    [Array]::Sort($names, [StringComparer]::OrdinalIgnoreCase)
    $entries = foreach ($name in $names) { $name + '=' + $targetEnvironment[$name] }
    $block = [string]::Join([string][char]0, [string[]]$entries) + [char]0 + [char]0
    $environment = [Runtime.InteropServices.Marshal]::StringToHGlobalUni($block)
    $flags = 0x08080400 # EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT
    if ($spec.console -eq 'inherit') { $flags = 0x00080400 }
    if (!$native::CreateProcessW([NullString]::Value, $line, [IntPtr]::Zero, [IntPtr]::Zero, $true, $flags,
        $environment, [Environment]::CurrentDirectory, $startup, $process)) { throw ('CreateProcess failed ' + $native::GetLastError()) }
    $handle = [Runtime.InteropServices.Marshal]::ReadIntPtr($process)
    if ($native::WaitForSingleObject($handle, [uint32]::MaxValue) -eq [uint32]::MaxValue) { throw 'WaitForSingleObject failed' }
    $code = [uint32]0
    if (!$native::GetExitCodeProcess($handle, [ref]$code)) { throw 'GetExitCodeProcess failed' }
    $exitCode = [BitConverter]::ToInt32([BitConverter]::GetBytes($code), 0)
} catch {
    [Console]::Error.WriteLine('trylo_process_job_failed: ' + $_.Exception.Message)
} finally {
    # The host owns the only job handle. This also runs after the root exits,
    # before reporting that exit through the host's own pipes.
    if ($job -ne [IntPtr]::Zero) { [void]$native::CloseHandle($job) }
    if ($process -ne [IntPtr]::Zero) {
        foreach ($offset in @(0, [IntPtr]::Size)) {
            $handle = [Runtime.InteropServices.Marshal]::ReadIntPtr($process, $offset)
            if ($handle -ne [IntPtr]::Zero) { [void]$native::CloseHandle($handle) }
        }
    }
    if ($attributesInitialized) { $native::DeleteProcThreadAttributeList($attributes) }
    foreach ($memory in @($limits, $attributes, $jobList, $startup, $process, $environment)) {
        if ($memory -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeHGlobal($memory) }
    }
}
exit $exitCode
`;
