#include "pch.h"
#include "CommentNG.h"
#include <algorithm>

namespace {
constexpr const wchar_t* kSection = L"NG";

struct SedRule
{
    bool disabled = false; // 'S'
    std::wstring pattern;
    std::wstring format;
};

// "s{d}pattern{d}format{d}" with an optional trailing "g", where {d} is the
// character after 's'. Same as ^([Ss])(.)([\s\S]+?)\2([\s\S]*?)\2g?$ (the
// shortest non-empty pattern, then the shortest format), parsed by hand
// because MSVC's std::wregex before 14.51 does not match characters from
// U+0100 up against [\s\S], so Japanese patterns would never parse.
bool ParseSedRule(const std::wstring& value, SedRule& rule)
{
    if (value.size() < 4 || (value[0] != L's' && value[0] != L'S')) return false;
    const wchar_t delimiter = value[1];
    for (size_t patternEnd = 3; patternEnd < value.size(); ++patternEnd) {
        if (value[patternEnd] != delimiter) continue;
        for (size_t formatEnd = patternEnd + 1; formatEnd < value.size(); ++formatEnd) {
            if (value[formatEnd] != delimiter) continue;
            const size_t rest = value.size() - formatEnd - 1;
            if (rest == 0 || (rest == 1 && value.back() == L'g')) {
                rule.disabled = value[0] == L'S';
                rule.pattern = value.substr(2, patternEnd - 2);
                rule.format = value.substr(patternEnd + 1, formatEnd - patternEnd - 1);
                return true;
            }
        }
    }
    return false;
}
}

std::string CommentNG::WideToUtf8(const std::wstring& w)
{
    if (w.empty()) return std::string();
    int len = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), static_cast<int>(w.size()),
                                  nullptr, 0, nullptr, nullptr);
    std::string s(len, '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.c_str(), static_cast<int>(w.size()),
                        &s[0], len, nullptr, nullptr);
    return s;
}

std::wstring CommentNG::Utf8ToWide(const std::string& s)
{
    if (s.empty()) return std::wstring();
    int len = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0);
    std::wstring w(len, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), &w[0], len);
    return w;
}

std::vector<std::string> CommentNG::SplitMailTokens(const std::string& mail)
{
    std::vector<std::string> tokens;
    std::string cur;
    for (char ch : mail) {
        if (ch == ' ' || ch == '\t') {
            if (!cur.empty()) { tokens.push_back(cur); cur.clear(); }
        } else {
            cur.push_back(ch);
        }
    }
    if (!cur.empty()) tokens.push_back(cur);
    return tokens;
}

void CommentNG::Load(const std::wstring& iniPath)
{
    m_iniPath = iniPath;
    m_regexes.clear();
    m_users.clear();
    m_commands.clear();
    LoadReplaces(iniPath);

    // Read the whole [NG] section: returns "Key=Value\0Key=Value\0\0".
    std::vector<wchar_t> buf(4096);
    DWORD n;
    for (;;) {
        n = GetPrivateProfileSectionW(kSection, buf.data(),
                                      static_cast<DWORD>(buf.size()), iniPath.c_str());
        if (n < buf.size() - 2) break;
        buf.resize(buf.size() * 2);
    }

    for (const wchar_t* p = buf.data(); *p; p += wcslen(p) + 1) {
        std::wstring entry(p);
        auto eq = entry.find(L'=');
        if (eq == std::wstring::npos) continue;
        std::wstring key = entry.substr(0, eq);
        std::wstring val = entry.substr(eq + 1);
        if (val.empty()) continue;
        std::string valU8 = WideToUtf8(val);

        // Compare key prefix case-insensitively.
        auto startsWith = [&key](const wchar_t* prefix) {
            size_t len = wcslen(prefix);
            if (key.size() < len) return false;
            return _wcsnicmp(key.c_str(), prefix, len) == 0;
        };

        if (startsWith(L"Regex")) {
            try {
                RegexRule rule{ valU8, std::wregex(val) };
                m_regexes.push_back(std::move(rule));
            } catch (const std::regex_error&) {
                // Skip invalid pattern.
            }
        } else if (startsWith(L"User")) {
            m_users.push_back(valU8);
        } else if (startsWith(L"Command")) {
            m_commands.push_back(valU8);
        }
    }
}

void CommentNG::LoadReplaces(const std::wstring& iniPath)
{
    m_replaces.clear();
    m_replaceErrors.clear();

    std::vector<wchar_t> buf(4096);
    for (;;) {
        DWORD n = GetPrivateProfileSectionW(L"CustomReplace", buf.data(),
                                            static_cast<DWORD>(buf.size()), iniPath.c_str());
        if (n < buf.size() - 2) break;
        buf.resize(buf.size() * 2);
    }

    // NicoJK互換: "Pattern{n} = s{区切り}正規表現{区切り}置換{区切り}g"。
    // 区切り文字は s の次の1文字。先頭が大文字 'S' のものは無効なパターンを表す。
    // 旧名の "Replace{n}" も受け付ける。処理順は {n} の昇順。
    for (const wchar_t* p = buf.data(); *p; p += wcslen(p) + 1) {
        std::wstring entry(p);
        auto eq = entry.find(L'=');
        if (eq == std::wstring::npos) continue;
        std::wstring key = entry.substr(0, eq);

        // キー名は Pattern{n} / Replace{n} のみ。Comment{n} などは読み飛ばす。
        size_t prefixLen = 0;
        if (key.size() > 7 && _wcsnicmp(key.c_str(), L"Pattern", 7) == 0) prefixLen = 7;
        else if (key.size() > 7 && _wcsnicmp(key.c_str(), L"Replace", 7) == 0) prefixLen = 7;
        if (prefixLen == 0) continue;
        wchar_t* endp = nullptr;
        long index = wcstol(key.c_str() + prefixLen, &endp, 10);
        if (endp == key.c_str() + prefixLen || (endp && *endp)) continue;

        const std::wstring val = entry.substr(eq + 1);
        SedRule sed;
        if (!ParseSedRule(val, sed)) {
            if (!val.empty()) m_replaceErrors.push_back(key);
            continue;
        }
        if (sed.disabled) continue; // 無効状態のパターン
        try {
            ReplaceRule r;
            r.key = static_cast<int>(index);
            r.re.assign(sed.pattern);
            r.fmt = sed.format;
            m_replaces.push_back(std::move(r));
        } catch (const std::regex_error&) {
            m_replaceErrors.push_back(key);
        }
    }
    std::stable_sort(m_replaces.begin(), m_replaces.end(),
                     [](const ReplaceRule& a, const ReplaceRule& b) { return a.key < b.key; });
}

bool CommentNG::ApplyReplace(std::string& tag) const
{
    if (m_replaces.empty()) return false;
    std::wstring wide = Utf8ToWide(tag);
    bool replaced = false;
    for (const auto& r : m_replaces) {
        try {
            std::wstring next = std::regex_replace(wide, r.re, r.fmt);
            if (next != wide) {
                wide.swap(next);
                replaced = true;
            }
        } catch (const std::regex_error&) {
            // 置換フォーマット異常のため無視する
        }
    }
    if (replaced) tag = WideToUtf8(wide);
    return replaced;
}

bool CommentNG::IsNG(const Comment& c) const
{
    return IsNGUser(c) || IsNGExceptUser(c);
}

bool CommentNG::IsNGUser(const Comment& c) const
{
    if (c.userId.empty()) return false;
    for (const auto& u : m_users) {
        if (u == c.userId) return true;
    }
    return false;
}

bool CommentNG::IsNGExceptUser(const Comment& c) const
{
    if (!c.mail.empty() && !m_commands.empty()) {
        auto tokens = SplitMailTokens(c.mail);
        for (const auto& tok : tokens) {
            for (const auto& cmd : m_commands) {
                if (tok == cmd) return true;
            }
        }
    }
    if (m_regexes.empty()) return false;
    // 「ａ」「ｱ」のような全角・半角の書き換えで NG ワードをよけられないよう、NFKC で
    // そろえた本文にも当てる。元の本文にも当てるので、全角で書いた既存パターンも効く。
    const std::wstring text = Utf8ToWide(c.text);
    const std::wstring normalized = NormalizeWide(text);
    for (const auto& r : m_regexes) {
        try {
            if (std::regex_search(text, r.re)) return true;
            if (normalized != text && std::regex_search(normalized, r.re)) return true;
        } catch (const std::regex_error&) {
            // Ignore at match time as well.
        }
    }
    return false;
}

std::string CommentNG::NormalizeForMatch(const std::string& text)
{
    // ASCII だけなら NFKC で変わらない。コメントの多くはここで終わる。
    if (std::all_of(text.begin(), text.end(), [](char ch) { return static_cast<unsigned char>(ch) < 0x80; }))
        return text;
    return WideToUtf8(NormalizeWide(Utf8ToWide(text)));
}

std::wstring CommentNG::NormalizeWide(const std::wstring& w)
{
    if (std::all_of(w.begin(), w.end(), [](wchar_t ch) { return ch < 0x80; }))
        return w;
    int len = NormalizeString(NormalizationKC, w.c_str(), static_cast<int>(w.size()), nullptr, 0);
    // 返る長さは見積もりなので、足りなければ言われた長さで取り直す。
    for (int tries = 0; len > 0 && tries < 3; ++tries) {
        std::wstring out(len, L'\0');
        int n = NormalizeString(NormalizationKC, w.c_str(), static_cast<int>(w.size()), &out[0], len);
        if (n > 0) {
            out.resize(n);
            return out;
        }
        if (GetLastError() != ERROR_INSUFFICIENT_BUFFER) break;
        len = -n;
    }
    return w; // 不正な文字などで正規化できなければ元の本文だけで判定する
}

bool CommentNG::HasUser(const std::string& userId) const
{
    for (const auto& u : m_users) {
        if (u == userId) return true;
    }
    return false;
}

int CommentNG::NextFreeIndex(const wchar_t* keyPrefix) const
{
    // Probe indices until an empty value is found.
    for (int i = 0; i < 100000; ++i) {
        wchar_t key[64];
        swprintf_s(key, L"%s%d", keyPrefix, i);
        wchar_t val[8];
        DWORD r = GetPrivateProfileStringW(kSection, key, L"", val,
                                           _countof(val), m_iniPath.c_str());
        if (r == 0) return i;
    }
    return 0;
}

bool CommentNG::AddUser(const std::string& userId)
{
    if (userId.empty() || m_iniPath.empty()) return false;
    if (HasUser(userId)) return false;

    int idx = NextFreeIndex(L"User");
    wchar_t key[64];
    swprintf_s(key, L"User%d", idx);
    if (!WritePrivateProfileStringW(kSection, key, Utf8ToWide(userId).c_str(), m_iniPath.c_str())) {
        return false;
    }
    m_users.push_back(userId);
    return true;
}

bool CommentNG::RemoveUser(const std::string& userId)
{
    if (userId.empty() || m_iniPath.empty()) return false;

    // Enumerate a snapshot of the complete section. Numeric keys can contain
    // gaps after an earlier removal, so probing User0, User1, ... cannot stop
    // at the first missing value.
    std::vector<wchar_t> buf(4096);
    for (;;) {
        DWORD n = GetPrivateProfileSectionW(kSection, buf.data(),
                                            static_cast<DWORD>(buf.size()), m_iniPath.c_str());
        if (n < buf.size() - 2) break;
        buf.resize(buf.size() * 2);
    }

    bool removed = false;
    for (const wchar_t* p = buf.data(); *p; p += wcslen(p) + 1) {
        std::wstring entry(p);
        auto eq = entry.find(L'=');
        if (eq == std::wstring::npos) continue;
        std::wstring key = entry.substr(0, eq);
        if (key.size() < 4 || _wcsnicmp(key.c_str(), L"User", 4) != 0) continue;
        if (WideToUtf8(entry.substr(eq + 1)) == userId &&
            WritePrivateProfileStringW(kSection, key.c_str(), nullptr, m_iniPath.c_str())) {
            removed = true;
        }
    }
    if (removed) {
        m_users.erase(std::remove(m_users.begin(), m_users.end(), userId), m_users.end());
    }
    return removed;
}

bool CommentNG::AddRegex(const std::string& pattern)
{
    if (pattern.empty() || m_iniPath.empty()) return false;
    for (const auto& r : m_regexes) {
        if (r.pattern == pattern) return false;
    }
    RegexRule rule;
    try {
        rule = RegexRule{ pattern, std::wregex(Utf8ToWide(pattern)) };
    } catch (const std::regex_error&) {
        return false;
    }

    int idx = NextFreeIndex(L"Regex");
    wchar_t key[64];
    swprintf_s(key, L"Regex%d", idx);
    if (!WritePrivateProfileStringW(kSection, key, Utf8ToWide(pattern).c_str(), m_iniPath.c_str())) {
        return false;
    }
    m_regexes.push_back(std::move(rule));
    return true;
}
