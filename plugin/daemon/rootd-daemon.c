// rootd-daemon：由 KernelSU/Magisk 的 su 启动，监听 127.0.0.1，给容器里的
// dsh-rootd 插件一条真 root 执行通道。
//
// 编译（本机 aarch64，静态链接）：
//   gcc -O2 -static -o rootd-daemon rootd-daemon.c
//
// 用法：
//   rootd-daemon --port 39671 --token-file /sdcard/Download/DSH-Go/rootd.token
//   rootd-daemon --port 39671 --token <hex>
//
// 协议（每条一行，base64 避免转义）：
//   C->S  AUTH <token>
//   C->S  EXEC <b64(cmd)> <timeout_ms>
//   S->C  OK <exit> <b64(stdout)>
//         <b64(stderr)>
//   或     ERR <b64(原因)>
// 只接受 127.0.0.1 连接；命令用 /system/bin/sh -c 执行。
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define MAX_LINE (1 << 20)
#define MAX_CMD (64 * 1024)
#define MAX_OUT (1 << 20)

static const char B64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static char *b64enc(const unsigned char *in, size_t n, size_t *outn) {
  size_t cap = ((n + 2) / 3) * 4 + 1;
  char *out = malloc(cap);
  if (!out) return NULL;
  size_t j = 0;
  for (size_t i = 0; i < n; i += 3) {
    unsigned v = in[i] << 16;
    if (i + 1 < n) v |= in[i + 1] << 8;
    if (i + 2 < n) v |= in[i + 2];
    out[j++] = B64[(v >> 18) & 63];
    out[j++] = B64[(v >> 12) & 63];
    out[j++] = i + 1 < n ? B64[(v >> 6) & 63] : '=';
    out[j++] = i + 2 < n ? B64[v & 63] : '=';
  }
  out[j] = 0;
  if (outn) *outn = j;
  return out;
}

static int b64val(int c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}

static unsigned char *b64dec(const char *in, size_t n, size_t *outn) {
  unsigned char *out = malloc(n / 4 * 3 + 4);
  if (!out) return NULL;
  size_t j = 0;
  int quad[4], qi = 0;
  for (size_t i = 0; i < n; i++) {
    if (in[i] == '=' || in[i] == '\n' || in[i] == '\r') break;
    int v = b64val((unsigned char)in[i]);
    if (v < 0) continue;
    quad[qi++] = v;
    if (qi == 4) {
      out[j++] = (quad[0] << 2) | (quad[1] >> 4);
      out[j++] = ((quad[1] & 15) << 4) | (quad[2] >> 2);
      out[j++] = ((quad[2] & 3) << 6) | quad[3];
      qi = 0;
    }
  }
  if (qi == 3) {
    out[j++] = (quad[0] << 2) | (quad[1] >> 4);
    out[j++] = ((quad[1] & 15) << 4) | (quad[2] >> 2);
  } else if (qi == 2) {
    out[j++] = (quad[0] << 2) | (quad[1] >> 4);
  }
  out[j] = 0;
  if (outn) *outn = j;
  return out;
}

static long now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1000L + ts.tv_nsec / 1000000L;
}

static int read_line(int fd, char *buf, size_t cap) {
  size_t i = 0;
  while (i + 1 < cap) {
    char c;
    ssize_t r = read(fd, &c, 1);
    if (r <= 0) return i > 0 ? (int)i : -1;
    if (c == '\n') break;
    buf[i++] = c;
  }
  buf[i] = 0;
  return (int)i;
}

static int write_all(int fd, const char *buf, size_t n) {
  while (n > 0) {
    ssize_t w = write(fd, buf, n);
    if (w <= 0) return -1;
    buf += w;
    n -= (size_t)w;
  }
  return 0;
}

// 捕获子进程输出，带超时 kill
static int run_cmd(const char *cmd, int timeout_ms, char **out, char **err, int *exit_code) {
  int op[2], ep[2];
  if (pipe(op) != 0 || pipe(ep) != 0) return -1;
  pid_t pid = fork();
  if (pid < 0) return -1;
  if (pid == 0) {
    setpgid(0, 0);
    dup2(op[1], 1);
    dup2(ep[1], 2);
    close(op[0]); close(op[1]); close(ep[0]); close(ep[1]);
    int devnull = open("/dev/null", O_RDONLY);
    if (devnull >= 0) { dup2(devnull, 0); close(devnull); }
    execl("/system/bin/sh", "sh", "-c", cmd, (char *)NULL);
    execl("/bin/sh", "sh", "-c", cmd, (char *)NULL);
    _exit(127);
  }
  close(op[1]); close(ep[1]);
  setpgid(pid, pid);

  size_t on = 0, en = 0;
  char *ob = malloc(MAX_OUT + 1), *eb = malloc(MAX_OUT + 1);
  if (!ob || !eb) { kill(pid, SIGKILL); return -1; }
  long start = now_ms();
  int status = 0;
  for (;;) {
    fd_set rf;
    FD_ZERO(&rf);
    FD_SET(op[0], &rf);
    FD_SET(ep[0], &rf);
    int maxfd = op[0] > ep[0] ? op[0] : ep[0];
    struct timeval tv = {0, 200000};
    int sel = select(maxfd + 1, &rf, NULL, NULL, &tv);
    if (sel > 0) {
      char tmp[8192];
      if (FD_ISSET(op[0], &rf)) {
        ssize_t r = read(op[0], tmp, sizeof tmp);
        if (r > 0 && on < MAX_OUT) {
          size_t take = (size_t)r < MAX_OUT - on ? (size_t)r : MAX_OUT - on;
          memcpy(ob + on, tmp, take);
          on += take;
        }
      }
      if (FD_ISSET(ep[0], &rf)) {
        ssize_t r = read(ep[0], tmp, sizeof tmp);
        if (r > 0 && en < MAX_OUT) {
          size_t take = (size_t)r < MAX_OUT - en ? (size_t)r : MAX_OUT - en;
          memcpy(eb + en, tmp, take);
          en += take;
        }
      }
    }
    pid_t w = waitpid(pid, &status, WNOHANG);
    if (w == pid) break;
    if (now_ms() - start > timeout_ms) {
      kill(-pid, SIGKILL);
      kill(pid, SIGKILL);
      waitpid(pid, &status, 0);
      break;
    }
  }
  close(op[0]); close(ep[0]);
  ob[on] = 0; eb[en] = 0;
  *out = ob; *err = eb;
  *exit_code = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + (WIFSIGNALED(status) ? WTERMSIG(status) : 0);
  return 0;
}

static char *load_token_file(const char *path) {
  FILE *f = fopen(path, "r");
  if (!f) return NULL;
  char buf[256] = {0};
  if (!fgets(buf, sizeof buf, f)) { fclose(f); return NULL; }
  fclose(f);
  size_t n = strcspn(buf, "\r\n");
  buf[n] = 0;
  return n > 0 ? strdup(buf) : NULL;
}

static void serve(int fd, const char *token) {
  char line[MAX_LINE];
  if (read_line(fd, line, 80) < 0) return;
  if (strncmp(line, "AUTH ", 5) != 0 || strcmp(line + 5, token) != 0) {
    const char *m = "AUTH 失败";
    size_t n; char *b = b64enc((const unsigned char *)m, strlen(m), &n);
    char *buf = malloc(n + 8);
    sprintf(buf, "ERR %s\n", b);
    write_all(fd, buf, strlen(buf));
    free(b); free(buf);
    return;
  }
  write_all(fd, "OK\n", 3);
  while (read_line(fd, line, MAX_LINE) > 0) {
    if (strncmp(line, "PING", 4) == 0) { write_all(fd, "PONG\n", 5); continue; }
    if (strncmp(line, "EXEC ", 5) != 0) { write_all(fd, "ERR badcmd\n", 11); continue; }
    char *b64 = line + 5;
    char *sp = strchr(b64, ' ');
    int timeout_ms = 10000;
    if (sp) { *sp = 0; timeout_ms = atoi(sp + 1); }
    if (timeout_ms <= 0 || timeout_ms > 60000) timeout_ms = 10000;
    size_t cn = 0;
    unsigned char *cmd = b64dec(b64, strlen(b64), &cn);
    if (!cmd || cn == 0 || cn > MAX_CMD) { write_all(fd, "ERR empty\n", 10); free(cmd); continue; }
    char *out = NULL, *err = NULL; int code = 0;
    if (run_cmd((const char *)cmd, timeout_ms, &out, &err, &code) != 0) {
      write_all(fd, "ERR spawn\n", 10);
    } else {
      size_t on, en;
      char *ob = b64enc((const unsigned char *)out, strlen(out), &on);
      char *eb = b64enc((const unsigned char *)err, strlen(err), &en);
      size_t cap = on + en + 64;
      char *buf = malloc(cap);
      int n = snprintf(buf, cap, "OK %d %s\n%s\n", code, ob, eb);
      write_all(fd, buf, (size_t)n);
      free(ob); free(eb); free(buf);
    }
    free(out); free(err); free(cmd);
  }
}

int main(int argc, char **argv) {
  int port = 39671;
  const char *token = NULL;
  char *token_owned = NULL;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--port") == 0 && i + 1 < argc) port = atoi(argv[++i]);
    else if (strcmp(argv[i], "--token") == 0 && i + 1 < argc) token = argv[++i];
    else if (strcmp(argv[i], "--token-file") == 0 && i + 1 < argc) { token_owned = load_token_file(argv[++i]); token = token_owned; }
  }
  if (!token || !*token) { fprintf(stderr, "需要 --token 或 --token-file\n"); return 2; }
  signal(SIGPIPE, SIG_IGN);
  int srv = socket(AF_INET, SOCK_STREAM, 0);
  if (srv < 0) { perror("socket"); return 1; }
  int one = 1;
  setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof addr);
  addr.sin_family = AF_INET;
  addr.sin_port = htons((unsigned short)port);
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  if (bind(srv, (struct sockaddr *)&addr, sizeof addr) != 0) { perror("bind"); return 1; }
  if (listen(srv, 8) != 0) { perror("listen"); return 1; }
  fprintf(stderr, "rootd-daemon uid=%d port=%d 就绪\n", (int)getuid(), port);
  for (;;) {
    int c = accept(srv, NULL, NULL);
    if (c < 0) continue;
    serve(c, token);
    close(c);
  }
}
