#include "pch.h"
#include "CommentLogReader.h"
#include "JkcnslReader.h"
#include <algorithm>
#include <string_view>
#include <unordered_set>

bool CommentLogReader::Configure(const std::wstring& folder, int jkID)
{
    m_folder = folder;
    m_jkID = jkID;
    m_files.clear();
    m_buf.clear();
    m_pos = 0;
    m_loadedFileIdx = -1;
    m_fileOffset = 0;
    m_partialLine.clear();
    m_lastScanTick = 0;

    if (folder.empty() || jkID <= 0) return false;
    RefreshFiles(true);
    return !m_files.empty();
}

void CommentLogReader::RefreshFiles(bool force)
{
    // ファイル一覧の走査は、追記を読み切ったときでも毎秒1回まで。
    const ULONGLONG now = GetTickCount64();
    if (!force && now - m_lastScanTick < 1000) return;
    m_lastScanTick = now;
    if (m_folder.empty() || m_jkID <= 0) return;
    const std::wstring loadedPath = m_loadedFileIdx >= 0 ? m_files[m_loadedFileIdx].second : L"";
    std::unordered_set<std::wstring> known;
    for (const auto& file : m_files) known.insert(file.second);
    const auto oldSize = m_files.size();

    wchar_t dir[64];
    swprintf_s(dir, L"\\jk%d\\", m_jkID);
    const std::wstring directory = m_folder + dir;
    const std::wstring pattern = directory + L"*.txt";

    WIN32_FIND_DATAW fd;
    HANDLE h = FindFirstFileW(pattern.c_str(), &fd);
    if (h == INVALID_HANDLE_VALUE) return;
    do {
        if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
        // file name like 0000000000.txt = start unix time
        long long start = _wtoll(fd.cFileName);
        if (start <= 0) continue;
        const std::wstring path = directory + fd.cFileName;
        if (known.insert(path).second)
            m_files.emplace_back(static_cast<time_t>(start), path);
    } while (FindNextFileW(h, &fd));
    FindClose(h);

    if (m_files.size() != oldSize)
    {
        std::sort(m_files.begin(), m_files.end());
        if (!loadedPath.empty())
        {
            for (size_t i = 0; i < m_files.size(); ++i)
                if (m_files[i].second == loadedPath) { m_loadedFileIdx = static_cast<int>(i); break; }
        }
    }
}

int CommentLogReader::FileIndexForTime(time_t t) const
{
    if (m_files.empty()) return -1;
    int idx = 0;
    for (int i = 0; i < static_cast<int>(m_files.size()); ++i) {
        if (m_files[i].first <= t) idx = i; else break;
    }
    return idx;
}

void CommentLogReader::LoadFile(int idx, bool append)
{
    if (idx < 0 || idx >= static_cast<int>(m_files.size())) return;
    if (!append) { m_buf.clear(); m_pos = 0; }
    // 追記の前に消費済みのコメントを捨てる。長時間の再生で読み込んだファイルの
    // 中身がm_bufに際限なく積み上がるのを防ぐ。
    else if (m_pos > 0) { m_buf.erase(m_buf.begin(), m_buf.begin() + m_pos); m_pos = 0; }

    m_loadedFileIdx = idx;
    m_fileOffset = 0;
    m_partialLine.clear();
    ReadMore();
}

bool CommentLogReader::ReadMore()
{
    if (m_loadedFileIdx < 0) return false;

    HANDLE h = CreateFileW(m_files[m_loadedFileIdx].second.c_str(), GENERIC_READ,
                           FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                           OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;

    LARGE_INTEGER size{};
    if (!GetFileSizeEx(h, &size)) { CloseHandle(h); return false; }
    if (size.QuadPart < m_fileOffset)
    {
        // ログが書き換えられて縮んだら先頭から読み直す。読み込み済みのコメントも
        // ここで捨てる。今の呼び出し元はいずれもm_bufを使い切ってから呼ぶので
        // 実際には空だが、残っていると読み直した分が日付順を崩して後ろに積まれ、
        // 同じコメントをもう一度配信してしまうため、この関数側で断っておく。
        m_fileOffset = 0;
        m_partialLine.clear();
        m_buf.clear();
        m_pos = 0;
    }
    LARGE_INTEGER offset{};
    offset.QuadPart = m_fileOffset;
    if (!SetFilePointerEx(h, offset, nullptr, FILE_BEGIN)) { CloseHandle(h); return false; }
    // 全ファイルの再読み込みを避け、追記分を64KiBずつ読み進める。
    char data[64 * 1024];
    DWORD read = 0;
    const bool ok = ReadFile(h, data, sizeof(data), &read, nullptr) != FALSE;
    CloseHandle(h);
    if (!ok || read == 0) return false;
    m_fileOffset += read;
    if (m_pos > 0) { m_buf.erase(m_buf.begin(), m_buf.begin() + m_pos); m_pos = 0; }
    m_partialLine.append(data, read);

    // Parse each line (raw <chat> tag) by reusing ParseChatLine (needs a '-' prefix).
    size_t start = 0;
    for (;;) {
        const size_t nl = m_partialLine.find('\n', start);
        if (nl == std::string::npos) break;
        std::string line = m_partialLine.substr(start, nl - start);
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (!line.empty() && line[0] == '<' && line.compare(0, 5, "<chat") == 0) {
            Comment c;
            if (JkcnslReader::ParseChatLine("-" + line, c)) {
                m_buf.push_back(std::move(c));
            }
        }
        start = nl + 1;
    }
    m_partialLine.erase(0, start);
    // 改行なしで終わる既存ログも扱う。タグの途中なら次の追記まで保持する。
    Comment trailing;
    if (JkcnslReader::ParseChatLine("-" + m_partialLine, trailing))
    {
        m_buf.push_back(std::move(trailing));
        m_partialLine.clear();
    }
    // 壊れたログに改行がなくても、保留中の行を際限なく貯めない。
    if (m_partialLine.size() > 1024 * 1024) m_partialLine.clear();
    return true;
}

/*static*/ long long CommentLogReader::FindStartOffset(const std::wstring& path, time_t t)
{
    HANDLE h = CreateFileW(path.c_str(), GENERIC_READ,
                           FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                           OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return 0;
    LARGE_INTEGER size{};
    if (!GetFileSizeEx(h, &size)) { CloseHandle(h); return 0; }

    // The date of the first whole <chat> line starting after offset, and where it starts.
    char window[8 * 1024];
    auto probe = [&](long long offset, long long& lineStart, time_t& date) {
        LARGE_INTEGER at{};
        at.QuadPart = offset;
        DWORD read = 0;
        if (!SetFilePointerEx(h, at, nullptr, FILE_BEGIN) ||
            !ReadFile(h, window, sizeof(window), &read, nullptr) || read == 0) return false;
        const std::string_view text(window, read);
        for (size_t start = text.find('\n'); start != std::string_view::npos; ) {
            ++start;
            const size_t end = text.find('\n', start);
            if (end == std::string_view::npos) return false;
            std::string line(text.substr(start, end - start));
            if (!line.empty() && line.back() == '\r') line.pop_back();
            Comment c;
            if (line.compare(0, 5, "<chat") == 0 && JkcnslReader::ParseChatLine("-" + line, c)) {
                lineStart = offset + static_cast<long long>(start);
                date = static_cast<time_t>(c.date);
                return true;
            }
            start = end;
        }
        return false;
    };

    // Invariant: lo is a line start with no comment after t before it.
    long long lo = 0, hi = size.QuadPart;
    while (hi - lo > static_cast<long long>(sizeof(window)))
    {
        const long long mid = lo + (hi - lo) / 2;
        long long lineStart = 0;
        time_t date = 0;
        if (probe(mid, lineStart, date) && date <= t && lineStart > lo) lo = lineStart;
        else hi = mid;
    }
    CloseHandle(h);
    return lo;
}

void CommentLogReader::Seek(time_t t)
{
    m_buf.clear();
    m_pos = 0;
    RefreshFiles(true);
    int i = FileIndexForTime(t);
    if (i < 0) return;
    m_loadedFileIdx = i;
    m_fileOffset = FindStartOffset(m_files[i].second, t);
    m_partialLine.clear();
    ReadMore();
    // Position at the first comment after t.
    m_pos = 0;
    for (;;) {
        while (m_pos < m_buf.size() && m_buf[m_pos].date <= t) ++m_pos;
        if (m_pos < m_buf.size() || !ReadMore()) break;
    }
}

std::vector<Comment> CommentLogReader::Read(time_t afterT, time_t untilT)
{
    std::vector<Comment> result;
    for (;;) {
        while (m_pos < m_buf.size() && m_buf[m_pos].date <= untilT) {
            if (m_buf[m_pos].date > afterT) result.push_back(m_buf[m_pos]);
            ++m_pos;
        }
        if (m_pos < m_buf.size()) break;
        if (ReadMore()) continue;
        RefreshFiles();
        // Configure時にファイルがなかった場合も、記録開始を後から検出する。
        if (m_loadedFileIdx < 0 && !m_files.empty()) {
            LoadFile(FileIndexForTime(afterT), false);
            continue;
        }
        // Buffer exhausted: load the next file if the clock has reached it.
        if (m_pos >= m_buf.size() &&
            m_loadedFileIdx + 1 < static_cast<int>(m_files.size()) &&
            m_files[m_loadedFileIdx + 1].first <= untilT) {
            LoadFile(m_loadedFileIdx + 1, true);
            continue;
        }
        break;
    }
    return result;
}
