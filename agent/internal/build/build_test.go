package build

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestCleanupManagedTempArtifactsRemovesOnlyOldManagedArtifacts(t *testing.T) {
	tmpDir := t.TempDir()
	oldTime := time.Now().Add(-48 * time.Hour)
	cutoff := time.Now().Add(-24 * time.Hour)

	oldArchive := filepath.Join(tmpDir, "backup-11111111-1111-1111-1111-111111111111.tar.gz")
	youngArchive := filepath.Join(tmpDir, "restore-22222222-2222-2222-2222-222222222222.tar.gz")
	unmanagedArchive := filepath.Join(tmpDir, "backup-not-a-build-id.tar.gz")
	oldExtractDir := filepath.Join(tmpDir, "restore-extract-33333333-3333-3333-3333-333333333333")

	if err := os.WriteFile(oldArchive, []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(youngArchive, []byte("young"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(unmanagedArchive, []byte("unmanaged"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(oldExtractDir, 0700); err != nil {
		t.Fatal(err)
	}

	for _, path := range []string{oldArchive, unmanagedArchive, oldExtractDir} {
		if err := os.Chtimes(path, oldTime, oldTime); err != nil {
			t.Fatal(err)
		}
	}

	if err := cleanupManagedTempArtifacts(tmpDir, cutoff); err != nil {
		t.Fatal(err)
	}

	assertMissing(t, oldArchive)
	assertMissing(t, oldExtractDir)
	assertExists(t, youngArchive)
	assertExists(t, unmanagedArchive)
}

func TestCleanupStaleBuildDirsRemovesOnlyOldDirectories(t *testing.T) {
	buildsDir := t.TempDir()
	oldTime := time.Now().Add(-2 * time.Hour)
	cutoff := time.Now().Add(-1 * time.Hour)

	oldDir := filepath.Join(buildsDir, "old-build")
	youngDir := filepath.Join(buildsDir, "young-build")
	filePath := filepath.Join(buildsDir, "not-a-dir")

	if err := os.Mkdir(oldDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(youngDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filePath, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(oldDir, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}

	if err := cleanupStaleBuildDirs(buildsDir, cutoff); err != nil {
		t.Fatal(err)
	}

	assertMissing(t, oldDir)
	assertExists(t, youngDir)
	assertExists(t, filePath)
}

func TestCloneFetchesExactPullRequestMergeRef(t *testing.T) {
	workDir := filepath.Join(t.TempDir(), "work")
	remoteDir := filepath.Join(t.TempDir(), "remote.git")
	runGit(t, "init", "--initial-branch", "main", workDir)
	runGit(t, "-C", workDir, "config", "user.name", "Test User")
	runGit(t, "-C", workDir, "config", "user.email", "test@example.com")
	if err := os.WriteFile(filepath.Join(workDir, "app.txt"), []byte("preview"), 0600); err != nil {
		t.Fatal(err)
	}
	runGit(t, "-C", workDir, "add", "app.txt")
	runGit(t, "-C", workDir, "commit", "-m", "preview merge")
	selectedSHA := runGit(t, "-C", workDir, "rev-parse", "HEAD")
	runGit(t, "clone", "--bare", workDir, remoteDir)
	runGit(t, "--git-dir", remoteDir, "update-ref", "refs/pull/42/merge", selectedSHA)

	buildDir := filepath.Join(t.TempDir(), "build")
	config := &Config{
		BuildID:   "build-1",
		CloneURL:  "file://" + remoteDir,
		CommitSha: selectedSHA,
		Branch:    "main",
		GitRef:    "refs/pull/42/merge",
	}
	builder := NewBuilder(t.TempDir(), nil)

	if err := builder.clone(context.Background(), config, buildDir); err != nil {
		t.Fatal(err)
	}
	if config.ResolvedCommitSha != selectedSHA {
		t.Fatalf("resolved commit = %s, want %s", config.ResolvedCommitSha, selectedSHA)
	}
}

func TestCloneDeepensConfiguredBranchForSelectedCommit(t *testing.T) {
	workDir := filepath.Join(t.TempDir(), "work")
	remoteDir := filepath.Join(t.TempDir(), "remote.git")
	runGit(t, "init", "--initial-branch", "main", workDir)
	runGit(t, "-C", workDir, "config", "user.name", "Test User")
	runGit(t, "-C", workDir, "config", "user.email", "test@example.com")

	var selectedSHA string
	for i := range 60 {
		filePath := filepath.Join(workDir, "history.txt")
		if err := os.WriteFile(filePath, []byte(strconv.Itoa(i)), 0600); err != nil {
			t.Fatal(err)
		}
		runGit(t, "-C", workDir, "add", "history.txt")
		runGit(t, "-C", workDir, "commit", "-m", "commit "+strconv.Itoa(i))
		if i == 5 {
			selectedSHA = runGit(t, "-C", workDir, "rev-parse", "HEAD")
		}
	}
	runGit(t, "clone", "--bare", workDir, remoteDir)

	buildDir := filepath.Join(t.TempDir(), "build")
	config := &Config{
		BuildID:   "build-1",
		CloneURL:  "file://" + remoteDir,
		CommitSha: selectedSHA,
		Branch:    "main",
	}
	if err := NewBuilder(t.TempDir(), nil).clone(context.Background(), config, buildDir); err != nil {
		t.Fatal(err)
	}
	if config.ResolvedCommitSha != selectedSHA {
		t.Fatalf("resolved commit = %s, want %s", config.ResolvedCommitSha, selectedSHA)
	}
}

func TestCloneRejectsMovedRef(t *testing.T) {
	workDir := filepath.Join(t.TempDir(), "work")
	remoteDir := filepath.Join(t.TempDir(), "remote.git")
	runGit(t, "init", "--initial-branch", "main", workDir)
	runGit(t, "-C", workDir, "config", "user.name", "Test User")
	runGit(t, "-C", workDir, "config", "user.email", "test@example.com")
	if err := os.WriteFile(filepath.Join(workDir, "app.txt"), []byte("first"), 0600); err != nil {
		t.Fatal(err)
	}
	runGit(t, "-C", workDir, "add", "app.txt")
	runGit(t, "-C", workDir, "commit", "-m", "first")
	expectedSHA := runGit(t, "-C", workDir, "rev-parse", "HEAD")
	if err := os.WriteFile(filepath.Join(workDir, "app.txt"), []byte("second"), 0600); err != nil {
		t.Fatal(err)
	}
	runGit(t, "-C", workDir, "commit", "-am", "second")
	movedSHA := runGit(t, "-C", workDir, "rev-parse", "HEAD")
	runGit(t, "clone", "--bare", workDir, remoteDir)
	runGit(t, "--git-dir", remoteDir, "update-ref", "refs/pull/42/merge", movedSHA)

	config := &Config{
		BuildID:   "build-1",
		CloneURL:  "file://" + remoteDir,
		CommitSha: expectedSHA,
		Branch:    "main",
		GitRef:    "refs/pull/42/merge",
	}
	err := NewBuilder(t.TempDir(), nil).clone(
		context.Background(),
		config,
		filepath.Join(t.TempDir(), "build"),
	)
	if err == nil || !strings.Contains(err.Error(), "fetched ref resolved to") {
		t.Fatalf("clone error = %v, want moved ref failure", err)
	}
}

func TestResolveBuildContext(t *testing.T) {
	buildDir := t.TempDir()
	nestedDir := filepath.Join(buildDir, "services", "api")
	if err := os.MkdirAll(nestedDir, 0700); err != nil {
		t.Fatal(err)
	}
	outsideDir := t.TempDir()

	tests := []struct {
		name    string
		rootDir string
		want    string
		wantErr bool
	}{
		{name: "repository root", rootDir: "", want: buildDir},
		{name: "safe nested root", rootDir: filepath.Join("services", "api"), want: nestedDir},
		{name: "windows separators", rootDir: `services\api`, want: nestedDir},
		{name: "absolute path", rootDir: outsideDir, wantErr: true},
		{name: "windows absolute path", rootDir: `C:\repo`, wantErr: true},
		{name: "UNC path", rootDir: `\\server\share`, wantErr: true},
		{name: "parent escape", rootDir: "..", wantErr: true},
		{name: "nested parent escape", rootDir: filepath.Join("services", "..", ".."), wantErr: true},
		{name: "windows parent escape", rootDir: `services\..\..`, wantErr: true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := resolveBuildContext(buildDir, tt.rootDir)
			if tt.wantErr {
				if err == nil || !strings.Contains(err.Error(), "root directory") {
					t.Fatalf("resolveBuildContext() error = %v, want clear root directory error", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if got != tt.want {
				t.Fatalf("resolveBuildContext() = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestResolveBuildContextRejectsSymlinkEscape(t *testing.T) {
	buildDir := t.TempDir()
	outsideDir := t.TempDir()
	if err := os.Symlink(outsideDir, filepath.Join(buildDir, "outside")); err != nil {
		t.Skipf("symlinks are not supported: %v", err)
	}

	_, err := resolveBuildContext(buildDir, "outside")
	if err == nil || !strings.Contains(err.Error(), "must resolve inside the cloned repository") {
		t.Fatalf("resolveBuildContext() error = %v, want symlink containment error", err)
	}
}

func TestResolveDockerfile(t *testing.T) {
	contextDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(contextDir, "Dockerfile"), []byte("FROM scratch"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(contextDir, "docker"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(contextDir, "docker", "Dockerfile.prod"), []byte("FROM scratch"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(contextDir, "Dockerfile.custom"), []byte("FROM scratch"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(contextDir, "dockerfiles"), 0700); err != nil {
		t.Fatal(err)
	}
	outsideDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(outsideDir, "Dockerfile"), []byte("FROM scratch"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(contextDir, "outside")); err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		name      string
		secrets   map[string]string
		directory string
		filename  string
		wantErr   bool
	}{
		{name: "default", secrets: map[string]string{}, directory: ".", filename: "Dockerfile"},
		{
			name:      "nested custom path",
			secrets:   map[string]string{dockerfilePathKey: "docker/Dockerfile.prod"},
			directory: "docker",
			filename:  "Dockerfile.prod",
		},
		{
			name:      "root custom filename",
			secrets:   map[string]string{dockerfilePathKey: "Dockerfile.custom"},
			directory: ".",
			filename:  "Dockerfile.custom",
		},
		{name: "missing custom path", secrets: map[string]string{dockerfilePathKey: "missing.Dockerfile"}, wantErr: true},
		{name: "empty custom path", secrets: map[string]string{dockerfilePathKey: "  "}, wantErr: true},
		{name: "absolute custom path", secrets: map[string]string{dockerfilePathKey: "/tmp/Dockerfile"}, wantErr: true},
		{name: "escaping custom path", secrets: map[string]string{dockerfilePathKey: "../Dockerfile"}, wantErr: true},
		{name: "directory custom path", secrets: map[string]string{dockerfilePathKey: "dockerfiles"}, wantErr: true},
		{name: "symlink escape", secrets: map[string]string{dockerfilePathKey: "outside/Dockerfile"}, wantErr: true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := resolveDockerfile(contextDir, tt.secrets)
			if tt.wantErr {
				if err == nil {
					t.Fatal("expected an error")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if !got.found || got.directory != tt.directory || got.filename != tt.filename {
				t.Fatalf("resolveDockerfile() = %+v, want directory=%q filename=%q", got, tt.directory, tt.filename)
			}
		})
	}
}

func TestResolveDockerfileFallsBackToRailpack(t *testing.T) {
	got, err := resolveDockerfile(t.TempDir(), map[string]string{})
	if err != nil {
		t.Fatal(err)
	}
	if got.found {
		t.Fatalf("resolveDockerfile() = %+v, want no Dockerfile", got)
	}
}

func TestReadImageDigest(t *testing.T) {
	digest := "sha256:" + strings.Repeat("a", 64)
	tests := []struct {
		name    string
		content string
		want    string
	}{
		{name: "valid", content: `{"containerimage.digest":"` + digest + `"}`, want: digest},
		{name: "missing digest", content: `{}`},
		{name: "wrong algorithm", content: `{"containerimage.digest":"sha512:` + strings.Repeat("a", 64) + `"}`},
		{name: "wrong length", content: `{"containerimage.digest":"sha256:abc"}`},
		{name: "non hex", content: `{"containerimage.digest":"sha256:` + strings.Repeat("g", 64) + `"}`},
		{name: "malformed json", content: `{`},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "metadata.json")
			if err := os.WriteFile(path, []byte(tt.content), 0600); err != nil {
				t.Fatal(err)
			}
			got, err := readImageDigest(path)
			if tt.want == "" {
				if err == nil {
					t.Fatalf("readImageDigest() = %q, want error", got)
				}
				return
			}
			if err != nil || got != tt.want {
				t.Fatalf("readImageDigest() = %q, %v, want %q, nil", got, err, tt.want)
			}
		})
	}

	if _, err := readImageDigest(filepath.Join(t.TempDir(), "missing.json")); err == nil {
		t.Fatal("readImageDigest() missing file: want error")
	}
}

func runGit(t *testing.T, args ...string) string {
	t.Helper()
	output, err := exec.Command("git", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %s: %v", args, output, err)
	}
	return strings.TrimSpace(string(output))
}

func assertExists(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("expected %s to exist: %v", path, err)
	}
}

func assertMissing(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("expected %s to be removed, got err=%v", path, err)
	}
}

func TestBuildCancellationKillsRunningCommand(t *testing.T) {
	binDir := t.TempDir()
	started := filepath.Join(t.TempDir(), "started")
	// The background child keeps the output pipe open unless the group is killed.
	script := "#!/bin/sh\nsleep 30 &\ntouch '" + started + "'\nwait\n"
	if err := os.WriteFile(filepath.Join(binDir, "git"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	previousInterval := cancelPollInterval
	cancelPollInterval = 10 * time.Millisecond
	t.Cleanup(func() { cancelPollInterval = previousInterval })

	checkCancelled := func() bool {
		_, err := os.Stat(started)
		return err == nil
	}
	config := &Config{BuildID: "build-1", CloneURL: "https://example.com/repo.git", CommitSha: "HEAD"}

	begin := time.Now()
	_, err := NewBuilder(t.TempDir(), nil).Build(context.Background(), config, checkCancelled, nil)
	if !errors.Is(err, ErrCancelled) {
		t.Fatalf("expected ErrCancelled, got %v", err)
	}
	if elapsed := time.Since(begin); elapsed > 10*time.Second {
		t.Fatalf("cancellation took %s", elapsed)
	}
}
