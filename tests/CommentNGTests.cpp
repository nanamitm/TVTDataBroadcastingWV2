// NG の正規表現は、元の本文と NFKC でそろえた本文の両方に当てる。
#include "CommentNG.h"
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>

static std::wstring WriteIni(const std::wstring& body)
{
    wchar_t dir[MAX_PATH];
    GetTempPathW(MAX_PATH, dir);
    std::wstring path = std::wstring(dir) + L"CommentNGTests.ini";
    // UTF-16LE (BOM 付き) にしないと GetPrivateProfileSectionW が日本語を読めない。
    std::ofstream f(std::filesystem::path(path), std::ios::binary | std::ios::trunc);
    f.write("\xFF\xFE", 2);
    f.write(reinterpret_cast<const char*>(body.data()), body.size() * sizeof(wchar_t));
    return path;
}

static bool IsNGText(const CommentNG& ng, const char* text)
{
    Comment c;
    c.text = text;
    return ng.IsNG(c);
}

static void Expect(bool cond, const char* what)
{
    if (!cond) throw std::runtime_error(what);
}

int main()
{
    try {
        Expect(CommentNG::NormalizeForMatch("ａｂＣ１２３") == "abC123", "Full-width ASCII was not narrowed");
        Expect(CommentNG::NormalizeForMatch("ｱｲｳ") == "アイウ", "Half-width kana was not widened");
        Expect(CommentNG::NormalizeForMatch("plain ascii") == "plain ascii", "ASCII text changed");
        Expect(CommentNG::NormalizeForMatch("漢字かな") == "漢字かな", "Ordinary Japanese changed");

        auto path = WriteIni(L"[NG]\r\nRegex0=spam\r\nRegex1=ｗｗｗ\r\nRegex2=アホ\r\n");
        CommentNG ng;
        ng.Load(path);
        Expect(IsNGText(ng, "spam"), "ASCII NG word was missed");
        Expect(IsNGText(ng, "ｓｐａｍ"), "Full-width NG word was missed");
        Expect(IsNGText(ng, "ｓpａm です"), "Mixed-width NG word was missed");
        Expect(IsNGText(ng, "ｗｗｗ"), "Full-width pattern no longer matches full-width text");
        Expect(IsNGText(ng, "ｱﾎ"), "Half-width kana NG word was missed");
        Expect(!IsNGText(ng, "spa m ｓｐａ"), "Unrelated comment was hidden");
        Expect(!IsNGText(ng, "ふつうのコメント"), "Ordinary comment was hidden");
        // Patterns see characters, not UTF-8 bytes: "." is one kana and the
        // class [ぁ-ん] spans hiragana, and a replacement keeps the text valid.
        path = WriteIni(L"[NG]\r\nRegex0=^[ぁ-ん]{3}$\r\nRegex1=^か.く$\r\n"
                        L"[CustomReplace]\r\nPattern0=s/あ./X/g\r\nPattern1=s|う|Y|\r\n"
                        L"Pattern2=s/壊れ/\r\nPattern3=S/う/Z/g\r\n");
        ng.Load(path);
        Expect(IsNGText(ng, "あいう"), "A hiragana class did not match three characters");
        Expect(!IsNGText(ng, "あいうえ") && !IsNGText(ng, "アイウ"), "A hiragana class matched too much");
        Expect(IsNGText(ng, "かきく"), "\".\" did not match one Japanese character");
        std::string tag = "<chat>あいう</chat>";
        Expect(ng.ApplyReplace(tag) && tag == "<chat>XY</chat>", "A replacement split a UTF-8 character");
        // A Japanese sed rule parses; a broken one is reported; 'S' disables one.
        Expect(ng.GetReplaceErrors().size() == 1 && ng.GetReplaceErrors()[0] == L"Pattern2",
               "Replace rules were not parsed as s{d}pattern{d}format{d}[g]");
        std::filesystem::remove(path);

        std::cout << "CommentNG tests passed\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
