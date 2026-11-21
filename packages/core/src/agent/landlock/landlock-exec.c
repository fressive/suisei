/*
 * landlock-exec — restrict filesystem access with Landlock, then exec a command.
 *
 * Landlock is an LSM: it needs no namespace or capability, so it keeps working
 * inside restricted containers where bubblewrap cannot create a mount namespace.
 * Paths that no rule grants are denied by the kernel, which covers globbing,
 * relative paths and symlinks alike — unlike a command-string blocklist.
 *
 * Usage:
 *   landlock-exec --ro /usr:/etc --rw /tmp:/work -- <cmd> [args...]
 *
 *   --ro  colon-separated directories granted read + directory-list + execute.
 *   --rw  colon-separated directories additionally granted write/create/remove.
 *
 * The ruleset is a whitelist: anything not covered by --ro/--rw is denied.
 * Rules are additive, so a broad rule on a parent directory would re-expose
 * everything below it — grant exactly the directories that are needed.
 *
 * Build:
 *   gcc -O2 -static -o landlock-exec landlock-exec.c
 */

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <linux/types.h>

/*
 * The access-right bits are defined here rather than taken from
 * <linux/landlock.h>, because that header lags the running kernel: a distro
 * with older headers would fail to compile on rights the kernel actually
 * supports. The values below are the stable Landlock UAPI.
 */
#ifndef LANDLOCK_ACCESS_FS_EXECUTE
#define LANDLOCK_ACCESS_FS_EXECUTE (1ULL << 0)
#endif
#ifndef LANDLOCK_ACCESS_FS_WRITE_FILE
#define LANDLOCK_ACCESS_FS_WRITE_FILE (1ULL << 1)
#endif
#ifndef LANDLOCK_ACCESS_FS_READ_FILE
#define LANDLOCK_ACCESS_FS_READ_FILE (1ULL << 2)
#endif
#ifndef LANDLOCK_ACCESS_FS_READ_DIR
#define LANDLOCK_ACCESS_FS_READ_DIR (1ULL << 3)
#endif
#ifndef LANDLOCK_ACCESS_FS_REMOVE_DIR
#define LANDLOCK_ACCESS_FS_REMOVE_DIR (1ULL << 4)
#endif
#ifndef LANDLOCK_ACCESS_FS_REMOVE_FILE
#define LANDLOCK_ACCESS_FS_REMOVE_FILE (1ULL << 5)
#endif
#ifndef LANDLOCK_ACCESS_FS_MAKE_CHAR
#define LANDLOCK_ACCESS_FS_MAKE_CHAR (1ULL << 6)
#endif
#ifndef LANDLOCK_ACCESS_FS_MAKE_DIR
#define LANDLOCK_ACCESS_FS_MAKE_DIR (1ULL << 7)
#endif
#ifndef LANDLOCK_ACCESS_FS_MAKE_REG
#define LANDLOCK_ACCESS_FS_MAKE_REG (1ULL << 8)
#endif
#ifndef LANDLOCK_ACCESS_FS_MAKE_SOCK
#define LANDLOCK_ACCESS_FS_MAKE_SOCK (1ULL << 9)
#endif
#ifndef LANDLOCK_ACCESS_FS_MAKE_FIFO
#define LANDLOCK_ACCESS_FS_MAKE_FIFO (1ULL << 10)
#endif
#ifndef LANDLOCK_ACCESS_FS_MAKE_BLOCK
#define LANDLOCK_ACCESS_FS_MAKE_BLOCK (1ULL << 11)
#endif
#ifndef LANDLOCK_ACCESS_FS_MAKE_SYM
#define LANDLOCK_ACCESS_FS_MAKE_SYM (1ULL << 12)
#endif
#ifndef LANDLOCK_ACCESS_FS_REFER
#define LANDLOCK_ACCESS_FS_REFER (1ULL << 13)
#endif
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif
#ifndef LANDLOCK_ACCESS_FS_IOCTL_DEV
#define LANDLOCK_ACCESS_FS_IOCTL_DEV (1ULL << 15)
#endif

#ifndef LANDLOCK_CREATE_RULESET_VERSION
#define LANDLOCK_CREATE_RULESET_VERSION 1
#endif

#ifndef LANDLOCK_RULE_PATH_BENEATH
#define LANDLOCK_RULE_PATH_BENEATH 1
#endif

#ifndef __NR_landlock_create_ruleset
#if defined(__x86_64__)
#define __NR_landlock_create_ruleset 444
#define __NR_landlock_add_rule 445
#define __NR_landlock_restrict_self 446
#elif defined(__aarch64__)
#define __NR_landlock_create_ruleset 444
#define __NR_landlock_add_rule 445
#define __NR_landlock_restrict_self 446
#endif
#endif

#ifndef LANDLOCK_RESTRICT_SELF
#define LANDLOCK_RESTRICT_SELF 1
#endif

/*
 * Minimal UAPI mirror. The kernel validates the struct size we pass, so we
 * define only the fields we use and let the ABI probe decide which rights
 * this kernel actually supports.
 */
struct landlock_ruleset_attr {
	__u64 handled_access_fs;
};

struct landlock_path_beneath_attr {
	__u64 allowed_access;
	__s32 parent_fd;
};

static int sys_create_ruleset(const struct landlock_ruleset_attr *attr, size_t size, __u32 flags) {
	return (int)syscall(__NR_landlock_create_ruleset, attr, size, flags);
}

static int sys_add_rule(int fd, int type, const void *attr, __u32 flags) {
	return (int)syscall(__NR_landlock_add_rule, fd, type, attr, flags);
}

static int sys_restrict_self(int fd, __u32 flags) {
	return (int)syscall(__NR_landlock_restrict_self, fd, flags);
}

/* Access rights every supported Landlock ABI understands. */
#define RO_MASK (LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | \
                 LANDLOCK_ACCESS_FS_READ_DIR)
#define RW_MASK (RO_MASK | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REMOVE_DIR | \
                 LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_CHAR | \
                 LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG | \
                 LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO | \
                 LANDLOCK_ACCESS_FS_MAKE_BLOCK | LANDLOCK_ACCESS_FS_MAKE_SYM | \
                 LANDLOCK_ACCESS_FS_REFER | LANDLOCK_ACCESS_FS_TRUNCATE)

/* Drop rights the running kernel does not know about, otherwise the ruleset is rejected. */
static __u64 trim_to_abi(__u64 handled, int abi) {
	if (abi < 2) handled &= ~((__u64)1 << 15); /* IOCTL_DEV */
	if (abi < 3) handled &= ~((__u64)1 << 6);  /* MAKE_CHAR */
	if (abi < 5) handled &= ~((__u64)1 << 14); /* TRUNCATE */
	if (abi < 6) handled &= ~(((__u64)1 << 9) | ((__u64)1 << 10) | ((__u64)1 << 11)); /* SOCK/FIFO/BLOCK */
	return handled;
}

/* Add one path-beneath rule. Returns 0 on success. */
static int add_path_rule(int ruleset_fd, const char *path, __u64 allowed) {
	int fd = open(path, O_PATH | O_DIRECTORY);
	if (fd < 0) {
		fprintf(stderr, "landlock-exec: open %s: %s\n", path, strerror(errno));
		return -1;
	}
	struct landlock_path_beneath_attr pb = { .allowed_access = allowed, .parent_fd = fd };
	int rc = sys_add_rule(ruleset_fd, LANDLOCK_RULE_PATH_BENEATH, &pb, 0);
	if (rc < 0) {
		fprintf(stderr, "landlock-exec: add_rule %s: %s\n", path, strerror(errno));
	}
	close(fd);
	return rc;
}

/* Add every directory in a colon-separated list. */
static int add_path_list(int ruleset_fd, const char *list, __u64 allowed) {
	if (!list || !*list) return 0;
	char *buf = strdup(list);
	if (!buf) return -1;
	int rc = 0;
	for (char *tok = strtok(buf, ":"); tok; tok = strtok(NULL, ":")) {
		if (!*tok) continue;
		if (add_path_rule(ruleset_fd, tok, allowed) != 0) rc = -1;
	}
	free(buf);
	return rc;
}

/* Report whether Landlock is usable here, without restricting anything. */
static int selftest(void) {
	int abi = sys_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
	if (abi < 1) {
		fprintf(stderr, "landlock-exec: unsupported kernel (abi=%d)\n", abi);
		return 3;
	}
	__u64 handled = trim_to_abi(RW_MASK, abi);
	struct landlock_ruleset_attr attr = { .handled_access_fs = handled };
	/*
	 * Do NOT pass LANDLOCK_CREATE_RULESET_VERSION together with a struct size:
	 * the kernel requires the size to match the ABI exactly. Passing 0 flags
	 * lets it accept whatever size we hand it.
	 */
	int fd = sys_create_ruleset(&attr, sizeof(attr), 0);
	if (fd < 0) {
		fprintf(stderr, "landlock-exec: create_ruleset: %s\n", strerror(errno));
		return 4;
	}
	close(fd);
	printf("landlock-exec: ok (abi=%d)\n", abi);
	return 0;
}

int main(int argc, char **argv) {
	if (argc >= 2 && strcmp(argv[1], "--selftest") == 0) {
		return selftest();
	}

	const char *ro = NULL;
	const char *rw = NULL;
	int cmd_index = -1;
	for (int i = 1; i < argc; i++) {
		if (strcmp(argv[i], "--") == 0) {
			cmd_index = i + 1;
			break;
		}
		if (strcmp(argv[i], "--ro") == 0 && i + 1 < argc) {
			ro = argv[++i];
		} else if (strcmp(argv[i], "--rw") == 0 && i + 1 < argc) {
			rw = argv[++i];
		} else {
			fprintf(stderr, "landlock-exec: unknown argument %s\n", argv[i]);
			return 2;
		}
	}
	if (cmd_index < 0 || cmd_index >= argc) {
		fprintf(stderr, "usage: landlock-exec [--ro DIRS] [--rw DIRS] -- <cmd> [args...]\n");
		return 2;
	}
	if (!ro && !rw) {
		fprintf(stderr, "landlock-exec: no rules given (pass --ro and/or --rw)\n");
		return 2;
	}

	int abi = sys_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
	if (abi < 1) {
		fprintf(stderr, "landlock-exec: unsupported kernel (abi=%d)\n", abi);
		return 3;
	}

	__u64 handled = trim_to_abi(RW_MASK, abi);
	struct landlock_ruleset_attr attr = { .handled_access_fs = handled };
	int ruleset_fd = sys_create_ruleset(&attr, sizeof(attr), 0);
	if (ruleset_fd < 0) {
		fprintf(stderr, "landlock-exec: create_ruleset: %s\n", strerror(errno));
		return 3;
	}

	if (add_path_list(ruleset_fd, ro, trim_to_abi(RO_MASK, abi)) != 0) {
		fprintf(stderr, "landlock-exec: failed to add read-only rules\n");
		return 4;
	}
	if (add_path_list(ruleset_fd, rw, trim_to_abi(RW_MASK, abi)) != 0) {
		fprintf(stderr, "landlock-exec: failed to add read-write rules\n");
		return 4;
	}

	if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
		fprintf(stderr, "landlock-exec: prctl(NO_NEW_PRIVS): %s\n", strerror(errno));
		return 5;
	}
	if (sys_restrict_self(ruleset_fd, 0) < 0) {
		fprintf(stderr, "landlock-exec: restrict_self: %s\n", strerror(errno));
		return 6;
	}
	close(ruleset_fd);

	/*
	 * Do not leak descriptors into the sandboxed process: an inherited descriptor
	 * is a way around the filesystem ruleset (it can read what it already holds).
	 */
	for (int fd = 3; fd < 1024; fd++) {
		close(fd);
	}

	execvp(argv[cmd_index], &argv[cmd_index]);
	fprintf(stderr, "landlock-exec: exec %s: %s\n", argv[cmd_index], strerror(errno));
	return 7;
}
