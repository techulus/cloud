package build

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"techulus/cloud-agent/internal/container"
	"techulus/cloud-agent/internal/paths"
)

type Config struct {
	BuildID           string
	CloneURL          string
	CommitSha         string
	Branch            string
	GitRef            string
	ImageRepository   string
	ImageURI          string
	ResolvedCommitSha string
	ServiceID         string
	ProjectID         string
	RootDir           string
	Secrets           map[string]string
	TargetPlatforms   []string
	DockerConfigDir   string
	TargetTLSVerify   bool
}

type LogSender interface {
	SendBuildLogs(buildID, serviceID, projectID string, logs []string) error
}

type Builder struct {
	dataDir   string
	logSender LogSender
}

const (
	staleBuildDirAge     = 1 * time.Hour
	staleTempArtifactAge = 24 * time.Hour
	dockerfilePathKey    = "TECHULUS_DOCKERFILE_PATH"
)

var ErrCancelled = errors.New("build cancelled")

var cancelPollInterval = 3 * time.Second

type dockerfileConfig struct {
	directory string
	filename  string
	found     bool
}

var managedTempArtifactPattern = regexp.MustCompile(`^(backup|restore)-[0-9a-fA-F-]{36}\.tar\.gz$|^restore-extract-[0-9a-fA-F-]{36}$`)
var windowsAbsoluteRootPattern = regexp.MustCompile(`^[A-Za-z]:[\\/]`)
var imageDigestPattern = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
var credentialURLPattern = regexp.MustCompile(`(?i)https?://[^\s/@]+(?::[^\s/@]*)?@`)
var pullRequestMergeRefPattern = regexp.MustCompile(`^refs/pull/[1-9][0-9]*/merge$`)

func NewBuilder(dataDir string, logSender LogSender) *Builder {
	return &Builder{
		dataDir:   dataDir,
		logSender: logSender,
	}
}

func (b *Builder) Build(ctx context.Context, config *Config, checkCancelled func() bool, onStatusChange func(status string)) (string, error) {
	buildDir := filepath.Join(b.dataDir, "builds", config.BuildID)

	if err := os.MkdirAll(buildDir, 0755); err != nil {
		return "", fmt.Errorf("failed to create build directory: %w", err)
	}

	defer func() {
		log.Printf("[build:%s] cleaning up build directory", truncateStr(config.BuildID, 8))
		os.RemoveAll(buildDir)
	}()

	if checkCancelled() {
		return "", ErrCancelled
	}

	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	go watchCancellation(ctx, cancel, checkCancelled)

	if err := b.clone(ctx, config, buildDir); err != nil {
		if errors.Is(context.Cause(ctx), ErrCancelled) {
			return "", ErrCancelled
		}
		return "", fmt.Errorf("clone failed: %w", err)
	}

	if checkCancelled() {
		return "", ErrCancelled
	}

	if onStatusChange != nil {
		onStatusChange("building")
	}

	artifact, err := b.buildAndPush(ctx, config, buildDir)
	if err != nil {
		if errors.Is(context.Cause(ctx), ErrCancelled) {
			return "", ErrCancelled
		}
		return "", fmt.Errorf("build failed: %w", err)
	}

	return artifact, nil
}

func watchCancellation(ctx context.Context, cancel context.CancelCauseFunc, checkCancelled func() bool) {
	ticker := time.NewTicker(cancelPollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if checkCancelled() {
				cancel(ErrCancelled)
				return
			}
		}
	}
}

// newCommand kills the whole process group on cancellation, since children such
// as git's transport helpers would otherwise hold the output pipes open.
func newCommand(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		if errors.Is(err, syscall.ESRCH) {
			return os.ErrProcessDone
		}
		return err
	}
	return cmd
}

func truncateStr(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen]
}

func tailLines(output string, n int) string {
	lines := strings.Split(strings.TrimSpace(output), "\n")
	if len(lines) <= n {
		return strings.TrimSpace(output)
	}
	return strings.Join(lines[len(lines)-n:], "\n")
}

func computeSecretsHash(secrets map[string]string) string {
	if len(secrets) == 0 {
		return ""
	}

	keys := make([]string, 0, len(secrets))
	for k := range secrets {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	var sb strings.Builder
	for _, k := range keys {
		sb.WriteString(k)
		sb.WriteString("=")
		sb.WriteString(secrets[k])
		sb.WriteString("\n")
	}

	hash := sha256.Sum256([]byte(sb.String()))
	return hex.EncodeToString(hash[:])
}

func (b *Builder) clone(ctx context.Context, config *Config, buildDir string) error {
	log.Printf("[build:%s] cloning repository", truncateStr(config.BuildID, 8))

	safeURL := config.CloneURL
	if idx := strings.Index(safeURL, "@"); idx != -1 {
		safeURL = "https://***@" + safeURL[idx+1:]
	}
	b.sendLog(config, fmt.Sprintf("Cloning %s", safeURL))
	if pullRequestMergeRefPattern.MatchString(config.GitRef) {
		return b.clonePullRequestRef(ctx, config, buildDir)
	}

	branch := config.Branch
	if branch == "" {
		branch = "main"
	}

	if config.CommitSha == "HEAD" {
		cmd := newCommand(ctx, "git", "clone", "--depth", "1", "--branch", branch, config.CloneURL, buildDir)
		output, err := b.runCommand(cmd, config)
		if err != nil {
			return fmt.Errorf("git clone failed: %s: %w", output, err)
		}
		b.sendLog(config, fmt.Sprintf("Cloned branch %s", branch))
	} else {
		if matched, _ := regexp.MatchString(`^[0-9a-fA-F]{40}$`, config.CommitSha); !matched {
			return fmt.Errorf("invalid exact commit SHA")
		}
		cmd := newCommand(ctx, "git", "clone", "--depth", "50", "--branch", branch, "--single-branch", config.CloneURL, buildDir)
		output, err := b.runCommand(cmd, config)
		if err != nil {
			return fmt.Errorf("git clone failed: %s: %w", output, err)
		}

		b.sendLog(config, fmt.Sprintf("Checking out commit %s", truncateStr(config.CommitSha, 8)))

		cmd = newCommand(ctx, "git", "-C", buildDir, "cat-file", "-e", config.CommitSha+"^{commit}")
		_, err = b.runCommand(cmd, config)
		if err != nil {
			b.sendLog(config, "Selected commit is outside the shallow clone; fetching full branch history")
			cmd = newCommand(ctx, "git", "-C", buildDir, "fetch", "--unshallow", "origin", branch)
			output, err = b.runCommand(cmd, config)
			if err != nil {
				return fmt.Errorf("git fetch full branch history failed: %s: %w", output, err)
			}
		}

		cmd = newCommand(ctx, "git", "-C", buildDir, "checkout", config.CommitSha)
		output, err = b.runCommand(cmd, config)
		if err != nil {
			return fmt.Errorf("git checkout failed: %s: %w", output, err)
		}
	}

	b.sendLog(config, "Clone completed")
	resolvedCommitSha, err := b.resolveCommitSha(ctx, config, buildDir)
	if err != nil {
		return err
	}
	if config.CommitSha != "HEAD" && !strings.EqualFold(resolvedCommitSha, config.CommitSha) {
		return fmt.Errorf("checked out commit %s, expected %s", resolvedCommitSha, config.CommitSha)
	}
	config.ResolvedCommitSha = resolvedCommitSha
	b.sendLog(config, fmt.Sprintf("Resolved commit %s", truncateStr(resolvedCommitSha, 8)))
	return nil
}

func (b *Builder) clonePullRequestRef(ctx context.Context, config *Config, buildDir string) error {
	if matched, _ := regexp.MatchString(`^[0-9a-fA-F]{40}$`, config.CommitSha); !matched {
		return fmt.Errorf("invalid exact commit SHA")
	}
	cmd := newCommand(ctx, "git", "init", buildDir)
	output, err := b.runCommand(cmd, config)
	if err != nil {
		return fmt.Errorf("git init failed: %s: %w", output, err)
	}
	cmd = newCommand(ctx, "git", "-C", buildDir, "remote", "add", "origin", config.CloneURL)
	output, err = b.runCommand(cmd, config)
	if err != nil {
		return fmt.Errorf("git remote setup failed: %s: %w", output, err)
	}
	cmd = newCommand(ctx, "git", "-C", buildDir, "fetch", "--depth", "1", "--no-tags", "origin", config.GitRef)
	output, err = b.runCommand(cmd, config)
	if err != nil {
		return fmt.Errorf("git fetch pull request ref failed: %s: %w", output, err)
	}
	cmd = newCommand(ctx, "git", "-C", buildDir, "rev-parse", "FETCH_HEAD")
	fetchedCommit, err := b.runCommand(cmd, config)
	if err != nil {
		return fmt.Errorf("git resolve fetched ref failed: %s: %w", fetchedCommit, err)
	}
	if !strings.EqualFold(strings.TrimSpace(fetchedCommit), config.CommitSha) {
		return fmt.Errorf("fetched ref resolved to %s, expected %s", strings.TrimSpace(fetchedCommit), config.CommitSha)
	}
	b.sendLog(config, fmt.Sprintf("Checking out commit %s", truncateStr(config.CommitSha, 8)))
	cmd = newCommand(ctx, "git", "-C", buildDir, "checkout", "--detach", config.CommitSha)
	output, err = b.runCommand(cmd, config)
	if err != nil {
		return fmt.Errorf("git checkout failed: %s: %w", output, err)
	}
	b.sendLog(config, "Clone completed")
	resolvedCommitSha, err := b.resolveCommitSha(ctx, config, buildDir)
	if err != nil {
		return err
	}
	if !strings.EqualFold(resolvedCommitSha, config.CommitSha) {
		return fmt.Errorf("checked out commit %s, expected %s", resolvedCommitSha, config.CommitSha)
	}
	config.ResolvedCommitSha = resolvedCommitSha
	b.sendLog(config, fmt.Sprintf("Resolved commit %s", truncateStr(resolvedCommitSha, 8)))
	return nil
}

func (b *Builder) resolveCommitSha(ctx context.Context, config *Config, buildDir string) (string, error) {
	cmd := newCommand(ctx, "git", "-C", buildDir, "rev-parse", "HEAD")
	output, err := b.runCommand(cmd, config)
	if err != nil {
		return "", fmt.Errorf("failed to resolve commit sha: %s: %w", output, err)
	}

	resolvedCommitSha := strings.TrimSpace(output)
	if resolvedCommitSha == "" {
		return "", fmt.Errorf("resolved commit sha is empty")
	}

	return resolvedCommitSha, nil
}

func (b *Builder) buildAndPush(ctx context.Context, config *Config, buildDir string) (string, error) {
	contextDir, err := resolveBuildContext(buildDir, config.RootDir)
	if err != nil {
		return "", err
	}
	if config.RootDir != "" {
		b.sendLog(config, fmt.Sprintf("Using root directory: %s", config.RootDir))
	}

	dockerfile, err := resolveDockerfile(contextDir, config.Secrets)
	if err != nil {
		return "", err
	}
	if config.ImageRepository == "" {
		return "", fmt.Errorf("image repository is required")
	}
	metadataPath := filepath.Join(buildDir, "build-metadata.json")

	buildkitAddr := os.Getenv("BUILDKIT_HOST")
	if buildkitAddr == "" {
		buildkitAddr = paths.BuildKitSocket
	}

	var secretArgs []string
	var secretEnv []string
	for key, value := range config.Secrets {
		if key == dockerfilePathKey {
			continue
		}
		secretArgs = append(secretArgs, "--secret", fmt.Sprintf("id=%s,env=%s", key, key))
		secretEnv = append(secretEnv, fmt.Sprintf("%s=%s", key, value))
	}

	platform := "linux/amd64"
	if len(config.TargetPlatforms) > 0 {
		platform = config.TargetPlatforms[0]
	}
	outputFlag := fmt.Sprintf("type=image,name=%s,push=true,push-by-digest=true", config.ImageRepository)
	if !config.TargetTLSVerify {
		outputFlag += ",registry.insecure=true"
	}

	if dockerfile.found {
		log.Printf("[build:%s] building with Dockerfile via buildctl for %s", truncateStr(config.BuildID, 8), platform)
		if configuredPath := strings.TrimSpace(config.Secrets[dockerfilePathKey]); configuredPath != "" {
			b.sendLog(config, fmt.Sprintf("Using Dockerfile: %s", configuredPath))
		} else {
			b.sendLog(config, "Using existing Dockerfile")
		}
		b.sendLog(config, fmt.Sprintf("Building and pushing %s", config.ImageRepository))

		args := []string{
			"--addr", buildkitAddr,
			"build",
			"--frontend", "dockerfile.v0",
			"--local", "context=.",
			"--local", fmt.Sprintf("dockerfile=%s", dockerfile.directory),
			"--opt", fmt.Sprintf("filename=%s", dockerfile.filename),
			"--opt", fmt.Sprintf("platform=%s", platform),
			"--output", outputFlag,
			"--metadata-file", metadataPath,
		}
		args = append(args, secretArgs...)

		cmd := newCommand(ctx, paths.BuildctlPath, args...)
		cmd.Dir = contextDir
		cmd.Env = append(os.Environ(), append(secretEnv, "DOCKER_CONFIG="+config.DockerConfigDir)...)
		output, err := b.runCommandStreaming(cmd, config)
		if err != nil {
			log.Printf("[build:%s] buildctl failed with output: %s", truncateStr(config.BuildID, 8), output)
			b.sendLog(config, fmt.Sprintf("Build error: %s", output))
			return "", fmt.Errorf("buildctl build failed:\n%s", tailLines(output, 20))
		}
	} else {
		log.Printf("[build:%s] building with Railpack via buildctl for %s", truncateStr(config.BuildID, 8), platform)
		b.sendLog(config, "No Dockerfile found, using Railpack...")

		b.sendLog(config, "Generating build plan...")
		prepareArgs := []string{"prepare", ".", "--plan-out", "railpack-plan.json"}
		for key, value := range config.Secrets {
			prepareArgs = append(prepareArgs, "--env", fmt.Sprintf("%s=%s", key, value))
		}

		cmd := newCommand(ctx, paths.RailpackPath, prepareArgs...)
		cmd.Dir = contextDir
		output, err := b.runCommandStreaming(cmd, config)
		if err != nil {
			log.Printf("[build:%s] railpack prepare failed with output: %s", truncateStr(config.BuildID, 8), output)
			b.sendLog(config, fmt.Sprintf("Railpack prepare error: %s", output))
			return "", fmt.Errorf("railpack prepare failed:\n%s", tailLines(output, 20))
		}

		b.sendLog(config, fmt.Sprintf("Building for %s...", platform))

		args := []string{
			"--addr", buildkitAddr,
			"build",
			"--frontend", "gateway.v0",
			"--opt", "source=ghcr.io/railwayapp/railpack-frontend:v0.15.4",
			"--local", "context=.",
			"--local", "dockerfile=.",
			"--opt", "filename=railpack-plan.json",
			"--opt", fmt.Sprintf("platform=%s", platform),
			"--output", outputFlag,
			"--metadata-file", metadataPath,
		}

		secretsHash := computeSecretsHash(config.Secrets)
		if secretsHash != "" {
			args = append(args, "--opt", fmt.Sprintf("build-arg:secrets-hash=%s", secretsHash))
		}
		args = append(args, secretArgs...)

		cmd = newCommand(ctx, paths.BuildctlPath, args...)
		cmd.Dir = contextDir
		cmd.Env = append(os.Environ(), append(secretEnv, "DOCKER_CONFIG="+config.DockerConfigDir)...)
		output, err = b.runCommandStreaming(cmd, config)
		if err != nil {
			log.Printf("[build:%s] buildctl failed for %s: %s", truncateStr(config.BuildID, 8), platform, output)
			b.sendLog(config, fmt.Sprintf("Build error (%s): %s", platform, output))
			return "", fmt.Errorf("buildctl build failed for %s:\n%s", platform, tailLines(output, 20))
		}
	}

	digest, err := readImageDigest(metadataPath)
	if err != nil {
		return "", err
	}
	b.sendLog(config, "Build completed")
	return fmt.Sprintf("%s@%s", config.ImageRepository, digest), nil
}

func readImageDigest(metadataPath string) (string, error) {
	data, err := os.ReadFile(metadataPath)
	if err != nil {
		return "", fmt.Errorf("failed to read build metadata: %w", err)
	}
	var metadata struct {
		Digest string `json:"containerimage.digest"`
	}
	if err := json.Unmarshal(data, &metadata); err != nil {
		return "", fmt.Errorf("failed to parse build metadata: %w", err)
	}
	if !imageDigestPattern.MatchString(metadata.Digest) {
		return "", fmt.Errorf("build metadata contains invalid containerimage.digest")
	}
	return metadata.Digest, nil
}

func resolveBuildContext(buildDir, rootDir string) (string, error) {
	if rootDir == "" {
		return buildDir, nil
	}

	if windowsAbsoluteRootPattern.MatchString(rootDir) {
		return "", fmt.Errorf("root directory %s must be relative to and inside the cloned repository", rootDir)
	}
	normalizedRoot := strings.ReplaceAll(rootDir, "\\", "/")
	cleanedRoot := filepath.Clean(filepath.FromSlash(normalizedRoot))
	if filepath.IsAbs(cleanedRoot) || cleanedRoot == ".." || strings.HasPrefix(cleanedRoot, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("root directory %s must be relative to and inside the cloned repository", rootDir)
	}

	contextDir := filepath.Join(buildDir, cleanedRoot)
	info, err := os.Stat(contextDir)
	if err != nil {
		return "", fmt.Errorf("root directory %s does not exist: %w", rootDir, err)
	}
	if !info.IsDir() {
		return "", fmt.Errorf("root directory %s is not a directory", rootDir)
	}

	resolvedBuildDir, err := filepath.EvalSymlinks(buildDir)
	if err != nil {
		return "", fmt.Errorf("failed to resolve cloned repository directory: %w", err)
	}
	resolvedContextDir, err := filepath.EvalSymlinks(contextDir)
	if err != nil {
		return "", fmt.Errorf("failed to resolve root directory %s: %w", rootDir, err)
	}
	relativePath, err := filepath.Rel(resolvedBuildDir, resolvedContextDir)
	if err != nil || relativePath == ".." || strings.HasPrefix(relativePath, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("root directory %s must resolve inside the cloned repository", rootDir)
	}

	return contextDir, nil
}

func resolveDockerfile(contextDir string, secrets map[string]string) (dockerfileConfig, error) {
	configuredPath, configured := secrets[dockerfilePathKey]
	configuredPath = strings.TrimSpace(configuredPath)
	if configured && configuredPath == "" {
		return dockerfileConfig{}, fmt.Errorf("%s cannot be empty", dockerfilePathKey)
	}

	if !configured {
		if _, err := os.Stat(filepath.Join(contextDir, "Dockerfile")); err == nil {
			return dockerfileConfig{directory: ".", filename: "Dockerfile", found: true}, nil
		} else if !os.IsNotExist(err) {
			return dockerfileConfig{}, fmt.Errorf("failed to inspect Dockerfile: %w", err)
		}
		return dockerfileConfig{}, nil
	}

	cleanedPath := filepath.Clean(configuredPath)
	if filepath.IsAbs(cleanedPath) || cleanedPath == ".." || strings.HasPrefix(cleanedPath, ".."+string(filepath.Separator)) {
		return dockerfileConfig{}, fmt.Errorf("%s must be relative to the service root directory", dockerfilePathKey)
	}

	info, err := os.Stat(filepath.Join(contextDir, cleanedPath))
	if err != nil {
		return dockerfileConfig{}, fmt.Errorf("dockerfile %s does not exist: %w", configuredPath, err)
	}
	if info.IsDir() {
		return dockerfileConfig{}, fmt.Errorf("dockerfile path %s is a directory", configuredPath)
	}
	resolvedContextDir, err := filepath.EvalSymlinks(contextDir)
	if err != nil {
		return dockerfileConfig{}, fmt.Errorf("failed to resolve service root directory: %w", err)
	}
	resolvedPath, err := filepath.EvalSymlinks(filepath.Join(contextDir, cleanedPath))
	if err != nil {
		return dockerfileConfig{}, fmt.Errorf("failed to resolve Dockerfile %s: %w", configuredPath, err)
	}
	relativePath, err := filepath.Rel(resolvedContextDir, resolvedPath)
	if err != nil || relativePath == ".." || strings.HasPrefix(relativePath, ".."+string(filepath.Separator)) {
		return dockerfileConfig{}, fmt.Errorf("%s must resolve inside the service root directory", dockerfilePathKey)
	}

	return dockerfileConfig{
		directory: filepath.Dir(cleanedPath),
		filename:  filepath.Base(cleanedPath),
		found:     true,
	}, nil
}

func (b *Builder) runCommand(cmd *exec.Cmd, config *Config) (string, error) {
	output, err := cmd.CombinedOutput()
	outputStr := credentialURLPattern.ReplaceAllString(string(output), "https://***@")

	if len(outputStr) > 0 {
		lines := strings.Split(strings.TrimSpace(outputStr), "\n")
		for _, line := range lines {
			if strings.TrimSpace(line) != "" {
				b.sendLog(config, line)
			}
		}
	}

	return outputStr, err
}

func (b *Builder) runCommandStreaming(cmd *exec.Cmd, config *Config) (string, error) {
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return "", err
	}

	stderr, err := cmd.StderrPipe()
	if err != nil {
		return "", err
	}

	if err := cmd.Start(); err != nil {
		return "", err
	}

	var mu sync.Mutex
	var outputLines []string
	logBuffer := make([]string, 0, 50)
	lastFlush := time.Now()

	flushLogs := func() {
		if len(logBuffer) > 0 && b.logSender != nil {
			if err := b.logSender.SendBuildLogs(config.BuildID, config.ServiceID, config.ProjectID, logBuffer); err != nil {
				log.Printf("[build:%s] failed to send %d log lines: %v", truncateStr(config.BuildID, 8), len(logBuffer), err)
			}
			logBuffer = logBuffer[:0]
			lastFlush = time.Now()
		}
	}

	var wg sync.WaitGroup
	wg.Add(2)

	go func() {
		defer wg.Done()
		scanner := bufio.NewScanner(stdout)
		for scanner.Scan() {
			line := scanner.Text()
			mu.Lock()
			outputLines = append(outputLines, line)
			logBuffer = append(logBuffer, line)
			if len(logBuffer) >= 50 || time.Since(lastFlush) > 2*time.Second {
				flushLogs()
			}
			mu.Unlock()
		}
	}()

	go func() {
		defer wg.Done()
		scanner := bufio.NewScanner(stderr)
		for scanner.Scan() {
			line := scanner.Text()
			mu.Lock()
			outputLines = append(outputLines, line)
			logBuffer = append(logBuffer, line)
			if len(logBuffer) >= 50 || time.Since(lastFlush) > 2*time.Second {
				flushLogs()
			}
			mu.Unlock()
		}
	}()

	wg.Wait()
	err = cmd.Wait()

	mu.Lock()
	flushLogs()
	mu.Unlock()

	return strings.Join(outputLines, "\n"), err
}

func (b *Builder) sendLog(config *Config, message string) {
	log.Printf("[build:%s] %s", truncateStr(config.BuildID, 8), message)
	if b.logSender != nil {
		b.logSender.SendBuildLogs(config.BuildID, config.ServiceID, config.ProjectID, []string{message})
	}
}

func (b *Builder) Cleanup() error {
	now := time.Now()
	var cleanupErrors []error

	if err := cleanupStaleBuildDirs(filepath.Join(b.dataDir, "builds"), now.Add(-staleBuildDirAge)); err != nil {
		cleanupErrors = append(cleanupErrors, err)
	}

	if err := cleanupManagedTempArtifacts(filepath.Join(b.dataDir, "tmp"), now.Add(-staleTempArtifactAge)); err != nil {
		cleanupErrors = append(cleanupErrors, err)
	}

	log.Printf("[build:cleanup] pruning unused images")
	if err := container.ImagePrune(); err != nil {
		cleanupErrors = append(cleanupErrors, err)
	}

	return errors.Join(cleanupErrors...)
}

func cleanupStaleBuildDirs(buildsDir string, cutoff time.Time) error {
	entries, err := os.ReadDir(buildsDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}

	var cleanupErrors []error
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}

		info, err := entry.Info()
		if err != nil {
			continue
		}

		if info.ModTime().Before(cutoff) {
			path := filepath.Join(buildsDir, entry.Name())
			log.Printf("[build:cleanup] removing stale build dir: %s", entry.Name())
			if err := os.RemoveAll(path); err != nil {
				cleanupErrors = append(cleanupErrors, err)
			}
		}
	}

	return errors.Join(cleanupErrors...)
}

func cleanupManagedTempArtifacts(tmpDir string, cutoff time.Time) error {
	entries, err := os.ReadDir(tmpDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}

	var cleanupErrors []error
	for _, entry := range entries {
		if !managedTempArtifactPattern.MatchString(entry.Name()) {
			continue
		}

		info, err := entry.Info()
		if err != nil {
			continue
		}

		if info.ModTime().After(cutoff) {
			continue
		}

		path := filepath.Join(tmpDir, entry.Name())
		log.Printf("[build:cleanup] removing stale temp artifact: %s", entry.Name())
		if err := os.RemoveAll(path); err != nil {
			cleanupErrors = append(cleanupErrors, err)
		}
	}

	return errors.Join(cleanupErrors...)
}

func CheckPrerequisites() error {
	if _, err := exec.LookPath("git"); err != nil {
		return fmt.Errorf("git not found: %w", err)
	}
	if _, err := os.Stat(paths.BuildctlPath); err != nil {
		return fmt.Errorf("buildctl not found at %s: %w", paths.BuildctlPath, err)
	}
	if _, err := os.Stat(paths.RailpackPath); err != nil {
		return fmt.Errorf("railpack not found at %s: %w", paths.RailpackPath, err)
	}
	if _, err := os.Stat(paths.CranePath); err != nil {
		return fmt.Errorf("crane not found at %s: %w", paths.CranePath, err)
	}
	return nil
}
