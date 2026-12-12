#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <aclapi.h>
#include <shlobj.h>
#include <sddl.h>
#include <userenv.h>
#include <io.h>

#include <filesystem>
#include <cstdio>
#include <cstring>
#include <exception>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

namespace fs = std::filesystem;
static const ULONGLONG diagnostic_process_started_at = GetTickCount64();
static HANDLE active_job = nullptr;
static SRWLOCK active_job_lock = SRWLOCK_INIT;

static BOOL WINAPI control_handler(DWORD) {
  AcquireSRWLockShared(&active_job_lock);
  if (active_job != nullptr) TerminateJobObject(active_job, 1);
  ReleaseSRWLockShared(&active_job_lock);
  return TRUE;
}

static void set_active_job(HANDLE job) {
  AcquireSRWLockExclusive(&active_job_lock);
  active_job = job;
  ReleaseSRWLockExclusive(&active_job_lock);
}

static void close_job(HANDLE job) {
  AcquireSRWLockExclusive(&active_job_lock);
  if (active_job == job) active_job = nullptr;
  CloseHandle(job);
  ReleaseSRWLockExclusive(&active_job_lock);
}

static void fail(const char* reason) {
  char message[256];
  int length = snprintf(message, sizeof(message), "{\"error\":\"%s\"}\n", reason);
  if (length > 0) _write(3, message, static_cast<unsigned int>(length));
}

static void fail_setup(const std::exception& error) {
  std::string reason = "containment_setup_failed_";
  for (const char character : std::string(error.what()).substr(0, 96)) {
    reason += (character >= 'a' && character <= 'z') ||
            (character >= '0' && character <= '9') || character == '-'
        ? character
        : '_';
  }
  fail(reason.c_str());
}

[[noreturn]] static void throw_last_error(const char* stage, DWORD error) {
  throw std::runtime_error(std::string(stage) + "-" + std::to_string(error));
}

static void write_utf8_stdout(const std::wstring& value) {
  int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.c_str(),
      static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
  if (size <= 0) throw std::runtime_error("profile path encoding");
  std::string encoded(static_cast<size_t>(size), '\0');
  if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.c_str(),
          static_cast<int>(value.size()), encoded.data(), size, nullptr, nullptr) != size) {
    throw std::runtime_error("profile path encoding");
  }
  encoded.push_back('\n');
  if (_write(STDOUT_FILENO, encoded.data(), static_cast<unsigned int>(encoded.size())) < 0) {
    throw std::runtime_error("profile path output");
  }
}

static bool valid_profile_name(const std::wstring& profile) {
  static constexpr wchar_t prefix[] = L"OpenChords.Analysis.";
  static constexpr size_t prefix_length = (sizeof(prefix) / sizeof(wchar_t)) - 1;
  static constexpr size_t uuid_length = 36;
  if (profile.rfind(prefix, 0) != 0 || profile.size() != prefix_length + uuid_length) return false;
  for (size_t index = 0; index < uuid_length; index += 1) {
    const wchar_t character = profile[prefix_length + index];
    const bool is_separator = index == 8 || index == 13 || index == 18 || index == 23;
    if (is_separator ? character != L'-' : !((character >= L'a' && character <= L'f') ||
                                                (character >= L'A' && character <= L'F') ||
                                                (character >= L'0' && character <= L'9'))) {
      return false;
    }
  }
  return true;
}

static fs::path local_app_data_root() {
  PWSTR local_app_data = nullptr;
  HRESULT result = SHGetKnownFolderPath(FOLDERID_LocalAppData, KF_FLAG_DEFAULT, nullptr,
      &local_app_data);
  if (FAILED(result) || local_app_data == nullptr) throw std::runtime_error("local app data");
  fs::path root(local_app_data);
  CoTaskMemFree(local_app_data);
  return fs::canonical(root);
}

static fs::path runtime_staging_path(const std::wstring& profile) {
  if (!valid_profile_name(profile)) throw std::runtime_error("profile name");
  return local_app_data_root() / L"OpenChords" / L"ContainmentRuntime" / profile;
}

static void destroy_revoke_probe(size_t ancestor, const char* step) {
  fprintf(stderr, "Native destroy revoke probe: ancestor=%zu step=%s\n", ancestor, step);
  fprintf(stderr, "Native revoke timing: ancestor=%zu step=%s elapsed_ms=%llu\n", ancestor, step,
      static_cast<unsigned long long>(GetTickCount64() - diagnostic_process_started_at));
  fflush(stderr);
}

static bool same_access_entries(PACL current, PACL updated) {
  if (current->AceCount != updated->AceCount) return false;
  for (DWORD index = 0; index < current->AceCount; ++index) {
    void* before = nullptr;
    void* after = nullptr;
    if (!GetAce(current, index, &before) || !GetAce(updated, index, &after)) return false;
    const WORD size = static_cast<ACE_HEADER*>(before)->AceSize;
    if (size != static_cast<ACE_HEADER*>(after)->AceSize ||
        std::memcmp(before, after, size) != 0) return false;
  }
  return true;
}

// Update only the referenced directory. The tree ACL APIs can reapply unrelated
// inheritable ACEs to every existing descendant of the user's profile.
static DWORD set_directory_dacl_only(HANDLE directory, PSECURITY_DESCRIPTOR original, PACL dacl) {
  SECURITY_DESCRIPTOR update{};
  SECURITY_DESCRIPTOR_CONTROL control{};
  DWORD revision = 0;
  if (!GetSecurityDescriptorControl(original, &control, &revision) ||
      !InitializeSecurityDescriptor(&update, SECURITY_DESCRIPTOR_REVISION) ||
      !SetSecurityDescriptorDacl(&update, TRUE, dacl, (control & SE_DACL_DEFAULTED) != 0)) {
    return GetLastError();
  }
  constexpr SECURITY_DESCRIPTOR_CONTROL flags =
      SE_DACL_PROTECTED | SE_DACL_AUTO_INHERITED | SE_DACL_AUTO_INHERIT_REQ;
  SECURITY_DESCRIPTOR_CONTROL preserved = control & flags;
  // NTFS retains auto-inherited status on a DACL update when both bits are supplied.
  if ((control & SE_DACL_AUTO_INHERITED) != 0) preserved |= SE_DACL_AUTO_INHERIT_REQ;
  if (!SetSecurityDescriptorControl(&update, flags, preserved) ||
      !SetKernelObjectSecurity(directory, DACL_SECURITY_INFORMATION, &update)) {
    return GetLastError();
  }
  return ERROR_SUCCESS;
}

static void update_shared_ancestor_traverse(
    const fs::path& path, PSID app_container_sid, ACCESS_MODE mode,
    size_t diagnostic_ancestor = 0) {
  const auto probe = [diagnostic_ancestor](const char* step) {
    if (diagnostic_ancestor != 0) destroy_revoke_probe(diagnostic_ancestor, step);
  };
  probe("canonical");
  if (fs::canonical(path) != path) {
    throw std::runtime_error("runtime staging shared ancestor");
  }
  probe("path_attributes");
  if ((GetFileAttributesW(path.c_str()) & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    throw std::runtime_error("runtime staging shared ancestor");
  }
  probe("mutex_create");
  HANDLE mutex = CreateMutexW(nullptr, FALSE, L"Local\\OpenChords.ContainmentRuntimeAcl");
  if (mutex == nullptr) throw std::runtime_error("runtime staging acl mutex");
  probe("mutex_wait");
  const DWORD wait = WaitForSingleObject(mutex, 5000);
  if (wait != WAIT_OBJECT_0 && wait != WAIT_ABANDONED) {
    CloseHandle(mutex);
    throw std::runtime_error("runtime staging acl lock");
  }
  PACL current_dacl = nullptr;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  probe("security_read");
  // Security and attribute access are compatible with other processes holding
  // this directory open without write or delete sharing.
  const auto open_directory = [&path](DWORD access) {
    return CreateFileW(path.c_str(), access, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  };
  HANDLE directory = open_directory(READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES);
  if (directory == INVALID_HANDLE_VALUE && GetLastError() == ERROR_ACCESS_DENIED) {
    // Recovery may only need to confirm that this SID has no entry.
    directory = open_directory(READ_CONTROL | FILE_READ_ATTRIBUTES);
  }
  DWORD result = directory == INVALID_HANDLE_VALUE ? GetLastError() : ERROR_SUCCESS;
  BY_HANDLE_FILE_INFORMATION info{};
  if (result == ERROR_SUCCESS && !GetFileInformationByHandle(directory, &info)) result = GetLastError();
  if (result == ERROR_SUCCESS && (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY |
      FILE_ATTRIBUTE_REPARSE_POINT)) != FILE_ATTRIBUTE_DIRECTORY) result = ERROR_INVALID_DATA;
  if (result == ERROR_SUCCESS) result = GetSecurityInfo(directory, SE_FILE_OBJECT,
      DACL_SECURITY_INFORMATION, nullptr, nullptr, &current_dacl, nullptr, &descriptor);
  PACL updated_dacl = nullptr;
  if (result == ERROR_SUCCESS && current_dacl != nullptr) {
    EXPLICIT_ACCESSW access{};
    access.grfAccessPermissions = FILE_TRAVERSE;
    access.grfAccessMode = mode;
    access.grfInheritance = NO_INHERITANCE;
    access.Trustee.TrusteeForm = TRUSTEE_IS_SID;
    access.Trustee.TrusteeType = TRUSTEE_IS_USER;
    access.Trustee.ptstrName = static_cast<LPWSTR>(app_container_sid);
    probe("acl_build");
    result = SetEntriesInAclW(1, &access, current_dacl, &updated_dacl);
    if (result == ERROR_SUCCESS &&
        !same_access_entries(current_dacl, updated_dacl)) {
      probe("security_write");
      result = set_directory_dacl_only(directory, descriptor, updated_dacl);
    }
  }
  probe("release");
  if (directory != INVALID_HANDLE_VALUE) CloseHandle(directory);
  if (updated_dacl != nullptr) LocalFree(updated_dacl);
  if (descriptor != nullptr) LocalFree(descriptor);
  ReleaseMutex(mutex);
  CloseHandle(mutex);
  probe("complete");
  if (result != ERROR_SUCCESS) throw_last_error("update shared ancestor traverse", result);
}

class ScopedProfileLaunchLock {
 public:
  explicit ScopedProfileLaunchLock(const std::wstring& profile) {
    const std::wstring name = L"Local\\OpenChords.ContainmentRuntime." + profile;
    mutex_ = CreateMutexW(nullptr, FALSE, name.c_str());
    if (mutex_ == nullptr) throw std::runtime_error("profile launch mutex");
    const DWORD wait = WaitForSingleObject(mutex_, 5000);
    if (wait != WAIT_OBJECT_0 && wait != WAIT_ABANDONED) {
      CloseHandle(mutex_);
      mutex_ = nullptr;
      throw std::runtime_error("profile launch lock");
    }
  }

  ScopedProfileLaunchLock(const ScopedProfileLaunchLock&) = delete;
  ScopedProfileLaunchLock& operator=(const ScopedProfileLaunchLock&) = delete;

  ~ScopedProfileLaunchLock() {
    if (mutex_ != nullptr) {
      ReleaseMutex(mutex_);
      CloseHandle(mutex_);
    }
  }

 private:
  HANDLE mutex_ = nullptr;
};

class ScopedAncestorTraverse {
 public:
  ScopedAncestorTraverse(const fs::path& runtime_root, PSID app_container_sid)
      : sid_storage_(GetLengthSid(app_container_sid)),
        paths_{runtime_root.parent_path().parent_path().parent_path().parent_path().parent_path(),
            runtime_root.parent_path().parent_path().parent_path().parent_path(),
            runtime_root.parent_path().parent_path().parent_path(),
            runtime_root.parent_path().parent_path(), runtime_root.parent_path()},
        granted_(paths_.size(), false) {
    sid_ = sid_storage_.data();
    if (!CopySid(static_cast<DWORD>(sid_storage_.size()), sid_, app_container_sid)) {
      throw std::runtime_error("copy app container sid");
    }
    try {
      for (size_t index = 0; index < paths_.size(); index += 1) {
        update_shared_ancestor_traverse(paths_[index], sid_, SET_ACCESS);
        granted_[index] = true;
      }
    } catch (...) {
      remove_noexcept();
      throw;
    }
  }

  ScopedAncestorTraverse(const ScopedAncestorTraverse&) = delete;
  ScopedAncestorTraverse& operator=(const ScopedAncestorTraverse&) = delete;

  ~ScopedAncestorTraverse() { remove_noexcept(); }

  void remove() {
    if (!remove_noexcept()) throw std::runtime_error("revoke shared ancestor traverse");
  }

  void enable_cleanup_diagnostics(bool enabled) { diagnostic_cleanup_ = enabled; }

 private:
  bool remove_noexcept() noexcept {
    bool removed = true;
    for (size_t index = paths_.size(); index > 0; index -= 1) {
      if (!granted_[index - 1]) continue;
      try {
        if (diagnostic_cleanup_) {
          update_shared_ancestor_traverse(
              paths_[index - 1], sid_, REVOKE_ACCESS, paths_.size() - index + 1);
        } else {
          update_shared_ancestor_traverse(paths_[index - 1], sid_, REVOKE_ACCESS);
        }
        granted_[index - 1] = false;
      } catch (...) {
        removed = false;
      }
    }
    return removed;
  }

  std::vector<unsigned char> sid_storage_;
  PSID sid_ = nullptr;
  std::vector<fs::path> paths_;
  std::vector<bool> granted_;
  bool diagnostic_cleanup_ = false;
};

static bool revoke_profile_ancestor_traverse(
    const std::wstring& profile, PSID app_container_sid) noexcept {
  bool removed = true;
  fs::path runtime_root;
  try {
    destroy_revoke_probe(0, "runtime_root");
    runtime_root = runtime_staging_path(profile);
  } catch (...) {
    return false;
  }
  size_t ancestor = 0;
  for (const fs::path& path :
      {runtime_root.parent_path(), runtime_root.parent_path().parent_path(),
          runtime_root.parent_path().parent_path().parent_path(),
          runtime_root.parent_path().parent_path().parent_path().parent_path(),
          runtime_root.parent_path().parent_path().parent_path().parent_path().parent_path()}) {
    ancestor += 1;
    try {
      destroy_revoke_probe(ancestor, "ancestor_attributes");
      const DWORD attributes = GetFileAttributesW(path.c_str());
      if (attributes == INVALID_FILE_ATTRIBUTES) {
        const DWORD error = GetLastError();
        if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) continue;
        removed = false;
        continue;
      }
      update_shared_ancestor_traverse(path, app_container_sid, REVOKE_ACCESS, ancestor);
    } catch (...) {
      removed = false;
    }
  }
  return removed;
}

static fs::path create_runtime_staging_root(const std::wstring& profile) {
  const fs::path target = runtime_staging_path(profile);
  fs::path root = target.parent_path().parent_path().parent_path();
  for (const fs::path& component : {fs::path(L"OpenChords"),
           fs::path(L"ContainmentRuntime"), fs::path(profile)}) {
    root /= component;
    fs::create_directory(root);
    if ((GetFileAttributesW(root.c_str()) & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
      throw std::runtime_error("runtime staging reparse");
    }
  }
  return fs::canonical(root);
}

static std::wstring windows_directory() {
  std::vector<wchar_t> buffer(MAX_PATH);
  UINT size = GetWindowsDirectoryW(buffer.data(), static_cast<UINT>(buffer.size()));
  if (size == 0) throw std::runtime_error("windows directory");
  if (size >= buffer.size()) {
    buffer.resize(static_cast<size_t>(size) + 1);
    size = GetWindowsDirectoryW(buffer.data(), static_cast<UINT>(buffer.size()));
    if (size == 0 || size >= buffer.size()) throw std::runtime_error("windows directory");
  }
  return std::wstring(buffer.data(), size);
}

static std::wstring value_after(const std::wstring& value, const wchar_t* prefix) {
  std::wstring expected(prefix);
  return value.rfind(expected, 0) == 0 ? value.substr(expected.size()) : L"";
}

static std::wstring profile_root(PSID sid) {
  LPWSTR sid_text = nullptr;
  if (!ConvertSidToStringSidW(sid, &sid_text)) throw std::runtime_error("sid string");
  PWSTR folder = nullptr;
  HRESULT result = GetAppContainerFolderPath(sid_text, &folder);
  LocalFree(sid_text);
  if (FAILED(result) || folder == nullptr) throw std::runtime_error("profile folder");
  std::wstring path(folder);
  CoTaskMemFree(folder);
  return path;
}

static PSID derive_profile(const std::wstring& profile) {
  PSID sid = nullptr;
  if (FAILED(DeriveAppContainerSidFromAppContainerName(profile.c_str(), &sid))) {
    throw std::runtime_error("derive profile");
  }
  return sid;
}

static bool is_strict_child(const fs::path& root, const fs::path& child) {
  fs::path relative = fs::relative(fs::canonical(child), fs::canonical(root));
  if (relative.empty() || relative.is_absolute()) return false;
  return *relative.begin() != L"..";
}

static bool canonical_path_is_strict_child(
    const fs::path& canonical_root, const fs::path& canonical_child) {
  fs::path relative = canonical_child.lexically_relative(canonical_root);
  if (relative.empty() || relative.is_absolute()) return false;
  return *relative.begin() != L"..";
}

static void reject_reparse_points(const fs::path& root) {
  if ((GetFileAttributesW(root.c_str()) & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
    throw std::runtime_error("reparse root");
  }
  const fs::path canonical_root = fs::canonical(root);
  for (const auto& entry : fs::recursive_directory_iterator(root)) {
    const DWORD attributes = GetFileAttributesW(entry.path().c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES || entry.is_symlink() ||
        (attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
      throw std::runtime_error("reparse entry");
    }
    if ((attributes & FILE_ATTRIBUTE_DIRECTORY) != 0 &&
        !canonical_path_is_strict_child(canonical_root, fs::canonical(entry.path()))) {
      throw std::runtime_error("runtime entry escaped root");
    }
  }
}

static fs::path existing_runtime_staging_root(const std::wstring& profile) {
  const fs::path expected = runtime_staging_path(profile);
  fs::path root = expected.parent_path().parent_path().parent_path();
  for (const fs::path& component : {fs::path(L"OpenChords"),
           fs::path(L"ContainmentRuntime"), fs::path(profile)}) {
    root /= component;
    const DWORD attributes = GetFileAttributesW(root.c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES ||
        (attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
      throw std::runtime_error("runtime staging ancestor");
    }
  }
  reject_reparse_points(root);
  const fs::path canonical_root = fs::canonical(root);
  if (canonical_root != expected) throw std::runtime_error("runtime staging path");
  return canonical_root;
}

static bool remove_runtime_staging_root(const std::wstring& profile) noexcept {
  try {
    const fs::path expected = runtime_staging_path(profile);
    fs::path root = expected.parent_path().parent_path().parent_path();
    for (const fs::path& component : {fs::path(L"OpenChords"),
             fs::path(L"ContainmentRuntime"), fs::path(profile)}) {
      root /= component;
      const DWORD attributes = GetFileAttributesW(root.c_str());
      if (attributes == INVALID_FILE_ATTRIBUTES) {
        const DWORD error = GetLastError();
        return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND;
      }
      if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) return false;
    }
    reject_reparse_points(root);
    if (fs::canonical(root) != expected) return false;
    fs::remove_all(root);
    return fs::symlink_status(root).type() == fs::file_type::not_found;
  } catch (...) {
    return false;
  }
}

static void grant_path_read_execute(
    const fs::path& path, PSID app_container_sid, PSID host_user_sid, DWORD inheritance) {
  EXPLICIT_ACCESSW grants[2]{};
  grants[0].grfAccessPermissions = FILE_ALL_ACCESS;
  grants[0].grfAccessMode = SET_ACCESS;
  grants[0].grfInheritance = inheritance;
  grants[0].Trustee.TrusteeForm = TRUSTEE_IS_SID;
  grants[0].Trustee.TrusteeType = TRUSTEE_IS_USER;
  grants[0].Trustee.ptstrName = static_cast<LPWSTR>(host_user_sid);
  grants[1].grfAccessPermissions = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
  grants[1].grfAccessMode = SET_ACCESS;
  grants[1].grfInheritance = inheritance;
  grants[1].Trustee.TrusteeForm = TRUSTEE_IS_SID;
  grants[1].Trustee.TrusteeType = TRUSTEE_IS_USER;
  grants[1].Trustee.ptstrName = static_cast<LPWSTR>(app_container_sid);
  PACL updated_dacl = nullptr;
  DWORD result = SetEntriesInAclW(2, grants, nullptr, &updated_dacl);
  if (result == ERROR_SUCCESS) {
    result = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
        nullptr, nullptr, updated_dacl, nullptr);
  }
  if (updated_dacl != nullptr) LocalFree(updated_dacl);
  if (result != ERROR_SUCCESS) throw_last_error("grant runtime access", result);
}

static void protect_empty_runtime_root(
    const fs::path& runtime_root, PSID app_container_sid, PSID host_user_sid) {
  // Protect the empty staging root before main copies the frozen runtime into
  // it. New descendants inherit this exact dual-principal DACL as they are
  // created, avoiding a SetNamedSecurityInfoW call for every packaged file.
  grant_path_read_execute(
      runtime_root, app_container_sid, host_user_sid, SUB_CONTAINERS_AND_OBJECTS_INHERIT);
}

static std::vector<unsigned char> current_user_token_information() {
  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
    throw std::runtime_error("open host token");
  }
  DWORD size = 0;
  GetTokenInformation(token, TokenUser, nullptr, 0, &size);
  if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || size < sizeof(TOKEN_USER)) {
    CloseHandle(token);
    throw std::runtime_error("size host user sid");
  }
  std::vector<unsigned char> information(size);
  const bool loaded = GetTokenInformation(token, TokenUser, information.data(), size, &size);
  CloseHandle(token);
  if (!loaded || !IsValidSid(reinterpret_cast<TOKEN_USER*>(information.data())->User.Sid)) {
    throw std::runtime_error("read host user sid");
  }
  return information;
}

static std::wstring quote(const std::wstring& value) {
  if (value.find_first_of(L" \t\"") == std::wstring::npos) return value;
  std::wstring output = L"\"";
  size_t slashes = 0;
  for (wchar_t character : value) {
    if (character == L'\\') slashes += 1;
    else if (character == L'\"') {
      output.append(slashes * 2 + 1, L'\\');
      output += character;
      slashes = 0;
    } else {
      output.append(slashes, L'\\');
      output += character;
      slashes = 0;
    }
  }
  output.append(slashes * 2, L'\\');
  return output + L"\"";
}

static bool verify_token(HANDLE process, PSID expected) {
  HANDLE token = nullptr;
  if (!OpenProcessToken(process, TOKEN_QUERY, &token)) return false;
  DWORD is_container = 0;
  DWORD size = 0;
  bool valid = GetTokenInformation(
      token, TokenIsAppContainer, &is_container, sizeof(is_container), &size) &&
      is_container != 0;
  GetTokenInformation(token, TokenAppContainerSid, nullptr, 0, &size);
  std::vector<unsigned char> buffer(size);
  if (valid && GetTokenInformation(token, TokenAppContainerSid, buffer.data(), size, &size)) {
    auto information = reinterpret_cast<TOKEN_APPCONTAINER_INFORMATION*>(buffer.data());
    valid = EqualSid(information->TokenAppContainer, expected);
  } else valid = false;
  CloseHandle(token);
  return valid;
}

static bool terminate_and_wait_for_empty_job(HANDLE job) {
  if (!TerminateJobObject(job, 1)) return false;
  ULONGLONG deadline = GetTickCount64() + 5000;
  while (true) {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
    if (!QueryInformationJobObject(
            job, JobObjectBasicAccountingInformation, &accounting, sizeof(accounting), nullptr)) {
      return false;
    }
    if (accounting.ActiveProcesses == 0) return true;
    if (GetTickCount64() >= deadline) return false;
    Sleep(10);
  }
}

static int prepare(const std::wstring& profile) {
  if (!valid_profile_name(profile)) throw std::runtime_error("profile name");
  PSID sid = nullptr;
  HRESULT result = CreateAppContainerProfile(
      profile.c_str(), L"Open Chords Analysis", L"Ephemeral offline analysis", nullptr, 0, &sid);
  if (result == HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)) {
    throw std::runtime_error("profile already exists");
  }
  if (FAILED(result)) throw std::runtime_error("create profile");
  fs::path runtime_root;
  try {
    runtime_root = create_runtime_staging_root(profile);
    auto host_user = current_user_token_information();
    protect_empty_runtime_root(runtime_root, sid,
        reinterpret_cast<TOKEN_USER*>(host_user.data())->User.Sid);
    write_utf8_stdout(profile_root(sid));
    write_utf8_stdout(local_app_data_root().wstring());
    write_utf8_stdout(runtime_root.wstring());
  } catch (...) {
    const std::exception_ptr failure = std::current_exception();
    FreeSid(sid);
    const HRESULT delete_result = DeleteAppContainerProfile(profile.c_str());
    const bool profile_removed = SUCCEEDED(delete_result) ||
        delete_result == HRESULT_FROM_WIN32(ERROR_NOT_FOUND) ||
        delete_result == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND);
    const bool runtime_removed = remove_runtime_staging_root(profile);
    if (!profile_removed || !runtime_removed) throw std::runtime_error("prepare cleanup");
    std::rethrow_exception(failure);
  }
  FreeSid(sid);
  return 0;
}

static int launch(int argc, wchar_t** argv, const std::wstring& profile) {
  if (!valid_profile_name(profile)) throw std::runtime_error("profile name");
  std::cerr << "Native launch phase: profile_lock" << std::endl;
  ScopedProfileLaunchLock profile_lock(profile);
  std::wstring workspace;
  std::wstring runtime_root;
  int separator = -1;
  for (int index = 1; index < argc; index += 1) {
    if (auto value = value_after(argv[index], L"--workspace="); !value.empty()) workspace = value;
    else if (auto value = value_after(argv[index], L"--runtime-root="); !value.empty()) runtime_root = value;
    else if (std::wstring(argv[index]) == L"--") { separator = index; break; }
  }
  if (workspace.empty() || runtime_root.empty() || separator < 0 || separator + 1 >= argc) {
    throw std::runtime_error("launch plan");
  }
  PSID sid = derive_profile(profile);
  fs::path root = profile_root(sid);
  fs::path expected_runtime_root = existing_runtime_staging_root(profile);
  fs::path executable = fs::canonical(argv[separator + 1]);
  if (!is_strict_child(root, workspace) ||
      fs::canonical(runtime_root) != expected_runtime_root ||
      !is_strict_child(runtime_root, executable)) {
    FreeSid(sid);
    throw std::runtime_error("path escaped profile");
  }
  std::cerr << "Native launch phase: runtime_tree" << std::endl;
  reject_reparse_points(workspace);
  reject_reparse_points(runtime_root);
  std::cerr << "Native launch phase: ancestor_access" << std::endl;
  ScopedAncestorTraverse ancestor_traverse(runtime_root, sid);

  std::cerr << "Native launch phase: process_setup" << std::endl;
  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  if (job == nullptr) throw std::runtime_error("create job");
  set_active_job(job);
  SetConsoleCtrlHandler(control_handler, TRUE);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags =
      JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE |
      JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_JOB_MEMORY;
  limits.BasicLimitInformation.ActiveProcessLimit = 8;
  const bool fusion = executable == expected_runtime_root / L"py" / L"python.exe";
  limits.ProcessMemoryLimit = (fusion ? 8ULL : 2ULL) * 1024 * 1024 * 1024;
  limits.JobMemoryLimit = (fusion ? 10ULL : 3ULL) * 1024 * 1024 * 1024;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
    close_job(job); FreeSid(sid); throw std::runtime_error("job limits");
  }

  SECURITY_CAPABILITIES capabilities{};
  capabilities.AppContainerSid = sid;
  SIZE_T attribute_size = 0;
  InitializeProcThreadAttributeList(nullptr, 4, 0, &attribute_size);
  auto attributes = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(
      HeapAlloc(GetProcessHeap(), 0, attribute_size));
  if (attributes == nullptr) {
    close_job(job); FreeSid(sid); throw std::runtime_error("security capabilities allocation");
  }
  if (!InitializeProcThreadAttributeList(attributes, 4, 0, &attribute_size)) {
    HeapFree(GetProcessHeap(), 0, attributes);
    close_job(job); FreeSid(sid); throw std::runtime_error("security capabilities");
  }
  if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
          &capabilities, sizeof(capabilities), nullptr, nullptr)) {
    DeleteProcThreadAttributeList(attributes);
    HeapFree(GetProcessHeap(), 0, attributes);
    close_job(job); FreeSid(sid); throw std::runtime_error("security capabilities");
  }
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
  startup.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
  startup.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  startup.lpAttributeList = attributes;
  if (!SetHandleInformation(
          startup.StartupInfo.hStdInput, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) ||
      !SetHandleInformation(
          startup.StartupInfo.hStdOutput, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) ||
      !SetHandleInformation(
          startup.StartupInfo.hStdError, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) {
    DeleteProcThreadAttributeList(attributes);
    HeapFree(GetProcessHeap(), 0, attributes);
    close_job(job);
    FreeSid(sid);
    throw std::runtime_error("protocol handle inheritance");
  }
  HANDLE inherited_handles[] = {
      startup.StartupInfo.hStdInput,
      startup.StartupInfo.hStdOutput,
      startup.StartupInfo.hStdError,
  };
  if (!UpdateProcThreadAttribute(
          attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited_handles,
          sizeof(inherited_handles), nullptr, nullptr)) {
    DeleteProcThreadAttributeList(attributes);
    HeapFree(GetProcessHeap(), 0, attributes);
    close_job(job);
    FreeSid(sid);
    throw std::runtime_error("handle allowlist");
  }
  DWORD child_process_policy = PROCESS_CREATION_CHILD_PROCESS_OVERRIDE;
  if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY,
          &child_process_policy, sizeof(child_process_policy), nullptr, nullptr)) {
    DeleteProcThreadAttributeList(attributes);
    HeapFree(GetProcessHeap(), 0, attributes);
    close_job(job);
    FreeSid(sid);
    throw std::runtime_error("child process policy");
  }
  HANDLE job_list[] = {job};
  if (!UpdateProcThreadAttribute(
          attributes, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, job_list,
          sizeof(job_list), nullptr, nullptr)) {
    DeleteProcThreadAttributeList(attributes);
    HeapFree(GetProcessHeap(), 0, attributes);
    close_job(job);
    FreeSid(sid);
    throw std::runtime_error("job allowlist");
  }
  std::wstring command = quote(argv[separator + 1]);
  command += L" ";
  if (fusion) {
    command += L"-IBu -X utf8 " + quote((expected_runtime_root / L"align.py").wstring());
    command += L" " + quote(workspace);
  } else {
    command += quote(L"--contained-workspace=" + workspace);
  }
  for (int index = separator + 2; index < argc; index += 1) {
    if (!command.empty()) command += L" ";
    command += quote(argv[index]);
  }
  std::vector<wchar_t> mutable_command(command.begin(), command.end());
  mutable_command.push_back(L'\0');
  std::wstring environment;
  const auto append_variable = [&environment](const std::wstring& entry) {
    environment.append(entry);
    environment.push_back(L'\0');
  };
  append_variable(L"APPDATA=" + workspace);
  append_variable(L"HOME=" + workspace);
  append_variable(L"LOCALAPPDATA=" + workspace);
  append_variable(L"PATH=");
  append_variable(L"SystemRoot=" + windows_directory());
  append_variable(L"TEMP=" + workspace);
  append_variable(L"TMP=" + workspace);
  append_variable(L"USERPROFILE=" + workspace);
  environment.push_back(L'\0');
  PROCESS_INFORMATION process{};
  std::cerr << "Native launch phase: create_process" << std::endl;
  bool created = CreateProcessW(executable.c_str(), mutable_command.data(), nullptr, nullptr, TRUE,
      CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT |
          EXTENDED_STARTUPINFO_PRESENT,
      environment.data(), runtime_root.c_str(), &startup.StartupInfo, &process);
  DWORD create_error = created ? ERROR_SUCCESS : GetLastError();
  DeleteProcThreadAttributeList(attributes);
  HeapFree(GetProcessHeap(), 0, attributes);
  if (!created) {
    close_job(job);
    FreeSid(sid);
    throw_last_error("create contained process", create_error);
  }
  std::cerr << "Native launch phase: verify_process" << std::endl;
  BOOL in_job = FALSE;
  if (!IsProcessInJob(process.hProcess, job, &in_job) || !in_job ||
      !verify_token(process.hProcess, sid)) {
    TerminateJobObject(job, 1); close_job(job); FreeSid(sid);
    throw std::runtime_error("verify process domain");
  }
  if (ResumeThread(process.hThread) == static_cast<DWORD>(-1)) {
    TerminateJobObject(job, 1);
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    close_job(job);
    FreeSid(sid);
    throw std::runtime_error("resume contained process");
  }
  static constexpr char evidence[] =
      "{\"appContainer\":true,\"backend\":\"windows-appcontainer-job\","
      "\"breakawayDisabled\":true,\"jobObject\":true,\"networkCapabilityCount\":0}\n";
  if (_write(3, evidence, sizeof(evidence) - 1) != sizeof(evidence) - 1) {
    TerminateJobObject(job, 1);
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    close_job(job);
    FreeSid(sid);
    throw std::runtime_error("containment evidence output");
  }
  const bool lifecycle_probe = [&]() {
    for (int index = separator + 2; index < argc; index += 1) {
      if (std::wstring(argv[index]).rfind(L"--containment-lifecycle-probe=", 0) == 0) return true;
    }
    return false;
  }();
  const auto lifecycle_phase = [lifecycle_probe](const char* phase) {
    if (!lifecycle_probe) return;
    fprintf(stderr, "Native lifecycle phase: %s\n", phase);
    fflush(stderr);
  };
  ancestor_traverse.enable_cleanup_diagnostics(lifecycle_probe);
  CloseHandle(process.hThread);
  lifecycle_phase("wait_parent");
  WaitForSingleObject(process.hProcess, INFINITE);
  lifecycle_phase("parent_exited");
  DWORD exit_code = 1;
  GetExitCodeProcess(process.hProcess, &exit_code);
  lifecycle_phase("drain_started");
  bool job_drained = terminate_and_wait_for_empty_job(job);
  lifecycle_phase("drain_completed");
  CloseHandle(process.hProcess);
  close_job(job);
  lifecycle_phase("cleanup_started");
  ancestor_traverse.remove();
  FreeSid(sid);
  lifecycle_phase("cleanup_completed");
  if (!job_drained) throw std::runtime_error("job did not drain");
  return static_cast<int>(exit_code);
}

int wmain(int argc, wchar_t** argv) {
  try {
    std::wstring profile;
    bool destroy = false;
    for (int index = 1; index < argc; index += 1) {
      if (auto value = value_after(argv[index], L"--prepare="); !value.empty()) return prepare(value);
      if (auto value = value_after(argv[index], L"--destroy="); !value.empty()) {
        profile = value; destroy = true; break;
      }
      if (auto value = value_after(argv[index], L"--profile="); !value.empty()) profile = value;
    }
    if (destroy) {
      if (!valid_profile_name(profile)) throw std::runtime_error("profile name");
      std::cerr << "Native destroy phase: lock" << std::endl;
      ScopedProfileLaunchLock profile_lock(profile);
      std::cerr << "Native destroy phase: derive" << std::endl;
      PSID sid = derive_profile(profile);
      std::cerr << "Native destroy phase: revoke" << std::endl;
      const bool traverse_removed = revoke_profile_ancestor_traverse(profile, sid);
      FreeSid(sid);
      std::cerr << "Native destroy phase: delete_profile" << std::endl;
      HRESULT result = DeleteAppContainerProfile(profile.c_str());
      const bool profile_removed = SUCCEEDED(result) ||
          result == HRESULT_FROM_WIN32(ERROR_NOT_FOUND) ||
          result == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND);
      std::cerr << "Native destroy phase: remove_runtime" << std::endl;
      const bool runtime_removed = remove_runtime_staging_root(profile);
      std::cerr << "Native destroy phase: complete" << std::endl;
      return traverse_removed && profile_removed && runtime_removed ? 0 : 1;
    }
    if (profile.empty()) throw std::runtime_error("profile missing");
    return launch(argc, argv, profile);
  } catch (const std::exception& error) {
    fail_setup(error);
    return 70;
  } catch (...) {
    fail("containment_setup_failed_unknown");
    return 70;
  }
}
