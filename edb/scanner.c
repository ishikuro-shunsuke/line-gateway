/* LINE の暗号化 DB(wxSQLite3 非 legacy AES-128)のマスターキーを、
 * LINE.exe のメモリから既知平文攻撃で探す。
 *   使い方: edb-scan <chat.edb> < <memory stream>
 *   stdin から走査対象のバイト列を読み、見つけた鍵の hex を 1 行だけ標準出力に出す。
 * 既知平文は edb の page 1 から作る(非 legacy では pagesize ヘッダが平文で残る)。
 * OpenSSL(libcrypto)の MD5 と AES-128 を使う。sqlite3mc には依存しない。 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <openssl/md5.h>
#include <openssl/aes.h>

static void md5(const unsigned char *in, int n, unsigned char out[16]) { MD5(in, n, out); }

/* sqlite3mcGenerateInitialVector(seed=page=1) */
static void page1_iv(unsigned char iv[16]) {
  unsigned char initkey[16];
  int z = 2; /* page+1 */
  for (int j = 0; j < 4; j++) {
    int q = z / 52774;
    z = 40692 * (z - 52774 * q) - 3791 * q;
    if (z < 0) z += 2147483399;
    initkey[4*j+0] = 0xff & z;      initkey[4*j+1] = 0xff & (z >> 8);
    initkey[4*j+2] = 0xff & (z>>16); initkey[4*j+3] = 0xff & (z >> 24);
  }
  md5(initkey, 16, iv);
}

int main(int argc, char **argv) {
  if (argc < 2) { fprintf(stderr, "usage: edb-scan <chat.edb> < memstream\n"); return 2; }
  /* page 1 から既知平文を作る */
  FILE *f = fopen(argv[1], "rb");
  if (!f) { perror("edb"); return 2; }
  unsigned char hdr[32];
  if (fread(hdr, 1, 32, f) != 32) { fprintf(stderr, "edb too small\n"); return 2; }
  fclose(f);
  unsigned char B_ORIG[16], HDR[8], iv[16];
  memcpy(B_ORIG, hdr + 8, 8);   /* 暗号文第1ブロック = disk[8..15] || disk[24..31] */
  memcpy(B_ORIG + 8, hdr + 24, 8);
  memcpy(HDR, hdr + 16, 8);     /* 既知平文 = disk[16..23](pagesize ヘッダ) */
  page1_iv(iv);

  /* 候補鍵ごとの派生: nkey = cand16 || {01 00 00 00}(page1 LE) || "sAlT" */
  unsigned char nkey[24];
  nkey[16] = 1; nkey[17] = 0; nkey[18] = 0; nkey[19] = 0;
  nkey[20] = 0x73; nkey[21] = 0x41; nkey[22] = 0x6c; nkey[23] = 0x54;

  const size_t CAP = 1 << 22;
  unsigned char *buf = malloc(CAP + 64);
  size_t carry = 0;
  long long hits = 0;
  for (;;) {
    size_t r = fread(buf + carry, 1, CAP, stdin);
    size_t avail = carry + r;
    if (avail < 16) { if (r == 0) break; carry = avail; continue; }
    size_t limit = avail - 15;
    for (size_t i = 0; i < limit; i++) {
      memcpy(nkey, buf + i, 16);
      unsigned char pagekey[16], rk_sched[256], out[16];
      md5(nkey, 24, pagekey);
      AES_KEY ak;
      AES_set_decrypt_key(pagekey, 128, &ak);
      (void)rk_sched;
      AES_decrypt(B_ORIG, out, &ak);     /* ECB の 1 ブロック */
      for (int k = 0; k < 8; k++) out[k] ^= iv[k];  /* CBC: 先頭ブロックは IV と XOR */
      if (memcmp(out, HDR, 8) == 0) {
        for (int k = 0; k < 16; k++) printf("%02x", buf[i + k]);
        printf("\n");
        fflush(stdout);
        return 0; /* 最初の一致で十分 */
      }
    }
    if (r == 0) break;
    carry = 15;
    memmove(buf, buf + avail - 15, 15);
  }
  fprintf(stderr, "no key found (hits=%lld)\n", hits);
  return 1;
}
