#pragma once
#include <windows.h>
#include <random>
#include <string>
#include <vector>

// Launching jkcnsl.exe with redirected standard handles.
//
// The child's stdout is a named pipe so that it can be read with overlapped I/O
// (as NicoJK does). The pipe name is random and the pipe must be its first
// instance, so another process cannot create it first and receive the output,
// and only one client (us) can connect. The child inherits exactly the three
// standard handles, not every inheritable handle in TVTest.
namespace JkcnslProcess
{

// Closes the handles it holds; Release() hands one over.
struct Pipes
{
    HANDLE childStdin = nullptr;   // inheritable, read end
    HANDLE parentStdin = nullptr;  // write end
    HANDLE childStdout = nullptr;  // inheritable, server end of the named pipe
    HANDLE parentStdout = nullptr; // overlapped client end
    HANDLE childStderr = nullptr;  // inheritable NUL

    Pipes() = default;
    Pipes(const Pipes&) = delete;
    Pipes& operator=(const Pipes&) = delete;
    ~Pipes() { CloseChildEnds(); Close(parentStdin); Close(parentStdout); }

    void CloseChildEnds() { Close(childStdin); Close(childStdout); Close(childStderr); }
    static HANDLE Release(HANDLE& h) { HANDLE r = h; h = nullptr; return r; }

private:
    static void Close(HANDLE& h)
    {
        if (h && h != INVALID_HANDLE_VALUE) CloseHandle(h);
        h = nullptr;
    }
};

inline std::wstring RandomPipeName(const wchar_t* prefix)
{
    // MSVC's random_device draws from the OS cryptographic generator.
    std::random_device random;
    wchar_t name[128];
    swprintf_s(name, L"\\\\.\\pipe\\%s_%08x_%08x%08x%08x%08x", prefix, GetCurrentProcessId(),
               random(), random(), random(), random());
    return name;
}

inline bool CreatePipes(const wchar_t* prefix, Pipes& pipes, DWORD bufferSize = 8192)
{
    SECURITY_ATTRIBUTES inherit{ sizeof(inherit), nullptr, TRUE };
    if (!CreatePipe(&pipes.childStdin, &pipes.parentStdin, &inherit, 0)) return false;
    if (!SetHandleInformation(pipes.parentStdin, HANDLE_FLAG_INHERIT, 0)) return false;

    const std::wstring name = RandomPipeName(prefix);
    pipes.childStdout = CreateNamedPipeW(name.c_str(),
        PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE,
        PIPE_TYPE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
        1, bufferSize, bufferSize, 0, &inherit);
    if (pipes.childStdout == INVALID_HANDLE_VALUE) { pipes.childStdout = nullptr; return false; }

    pipes.parentStdout = CreateFileW(name.c_str(), GENERIC_READ, 0, nullptr, OPEN_EXISTING,
                                     FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OVERLAPPED, nullptr);
    if (pipes.parentStdout == INVALID_HANDLE_VALUE) { pipes.parentStdout = nullptr; return false; }

    pipes.childStderr = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                    &inherit, OPEN_EXISTING, 0, nullptr);
    if (pipes.childStderr == INVALID_HANDLE_VALUE) { pipes.childStderr = nullptr; return false; }
    return true;
}

// Starts commandLine with the pipes' child ends as its standard handles and
// closes them here. Only those handles are inherited.
inline bool Launch(std::wstring commandLine, Pipes& pipes, PROCESS_INFORMATION& pi)
{
    pi = {};
    HANDLE handles[] = { pipes.childStdin, pipes.childStdout, pipes.childStderr };
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
    std::vector<char> buffer(size);
    auto attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(buffer.data());
    if (!InitializeProcThreadAttributeList(attributes, 1, 0, &size)) return false;
    bool created = false;
    if (UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                  handles, sizeof(handles), nullptr, nullptr))
    {
        STARTUPINFOEXW si{};
        si.StartupInfo.cb = sizeof(si);
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = pipes.childStdin;
        si.StartupInfo.hStdOutput = pipes.childStdout;
        si.StartupInfo.hStdError = pipes.childStderr;
        si.lpAttributeList = attributes;
        created = CreateProcessW(nullptr, commandLine.data(), nullptr, nullptr, TRUE,
                                 CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
                                 nullptr, nullptr, &si.StartupInfo, &pi) != FALSE;
    }
    DeleteProcThreadAttributeList(attributes);
    // The child owns its ends now; closing ours lets the read end see EOF on exit.
    pipes.CloseChildEnds();
    return created;
}

}
