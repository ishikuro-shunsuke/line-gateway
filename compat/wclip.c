/* Wine の中から Windows のクリップボードを直接読み書きする。
 * X（xclip）経由だと Wine との同期が遅れ、古い中身が貼られたり読めたりするため。
 *   wclip get   … CF_UNICODETEXT を UTF-8 で stdout に出す（無ければ何も出さない）
 *   wclip text  … stdin の UTF-8 を CF_UNICODETEXT に載せる
 *   wclip png   … stdin の PNG を "PNG" 形式で載せる（LINE は CF_DIB だと貼り付けない）
 */
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static char *slurp(DWORD *len) {
  HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
  DWORD cap = 1 << 16, n = 0, r;
  char *b = malloc(cap);
  while (ReadFile(in, b + n, cap - n, &r, NULL) && r) {
    n += r;
    if (n == cap) b = realloc(b, cap *= 2);
  }
  *len = n;
  return b;
}

static void open_clipboard(void) {
  for (int i = 0; i < 50; i++) {
    if (OpenClipboard(NULL)) return;
    Sleep(100);
  }
  exit(2);
}

static void put(UINT format, const void *data, SIZE_T len) {
  HGLOBAL g = GlobalAlloc(GMEM_MOVEABLE, len);
  memcpy(GlobalLock(g), data, len);
  GlobalUnlock(g);
  open_clipboard();
  EmptyClipboard();
  HANDLE ok = SetClipboardData(format, g);
  CloseClipboard();
  if (!ok) exit(3);
}

int main(int argc, char **argv) {
  if (argc != 2) return 1;
  if (!strcmp(argv[1], "get")) {
    open_clipboard();
    HANDLE h = GetClipboardData(CF_UNICODETEXT);
    if (h) {
      const wchar_t *w = GlobalLock(h);
      int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
      char *s = malloc(n);
      WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL);
      fwrite(s, 1, n - 1, stdout);
      GlobalUnlock(h);
    }
    CloseClipboard();
    return 0;
  }
  DWORD len;
  char *b = slurp(&len);
  if (!strcmp(argv[1], "text")) {
    int n = MultiByteToWideChar(CP_UTF8, 0, b, len, NULL, 0);
    wchar_t *w = calloc(n + 1, sizeof *w);
    MultiByteToWideChar(CP_UTF8, 0, b, len, w, n);
    put(CF_UNICODETEXT, w, (n + 1) * sizeof *w);
    return 0;
  }
  if (!strcmp(argv[1], "png")) {
    put(RegisterClipboardFormatA("PNG"), b, len);
    return 0;
  }
  return 1;
}
