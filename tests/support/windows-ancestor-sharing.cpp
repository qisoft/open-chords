// Exercise the same directory grant and revoke used by the installed worker.
#define wmain containment_launcher_entry
#include "../../native/windows/containment-launcher.cpp"
#undef wmain

struct DirectoryAcl {
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  PACL dacl = nullptr;
  SECURITY_DESCRIPTOR_CONTROL control = 0;

  explicit DirectoryAcl(const fs::path& path) {
    DWORD result = GetNamedSecurityInfoW(path.c_str(), SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION, nullptr, nullptr, &dacl, nullptr, &descriptor);
    if (result != ERROR_SUCCESS) throw_last_error("read fixture acl", result);
    DWORD revision = 0;
    if (!dacl || !GetSecurityDescriptorControl(descriptor, &control, &revision))
      throw std::runtime_error("invalid fixture acl");
  }

  DirectoryAcl(const DirectoryAcl&) = delete;
  ~DirectoryAcl() { LocalFree(descriptor); }

  bool matches(const DirectoryAcl& other) const {
    return control == other.control && same_access_entries(dacl, other.dacl);
  }
  bool has_traverse(PSID sid) const {
    for (DWORD i = 0; i < dacl->AceCount; ++i) {
      void* raw = nullptr;
      if (!GetAce(dacl, i, &raw)) throw_last_error("read fixture ace", GetLastError());
      const auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
      if (ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE && ace->Header.AceFlags == 0 &&
          ace->Mask == FILE_TRAVERSE && EqualSid(const_cast<DWORD*>(&ace->SidStart), sid)) return true;
    }
    return false;
  }
};

static void verify(const fs::path& directory, PSID sid) {
  const auto child = directory / L"child";
  fs::create_directory(child);
  const DirectoryAcl before(directory), child_before(child);
  HANDLE held = CreateFileW(directory.c_str(), FILE_LIST_DIRECTORY, FILE_SHARE_READ,
      nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr);
  if (held == INVALID_HANDLE_VALUE) throw_last_error("hold directory", GetLastError());
  try {
    HANDLE old = CreateFileW(directory.c_str(), MAXIMUM_ALLOWED,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (old != INVALID_HANDLE_VALUE) {
      CloseHandle(old);
      throw std::runtime_error("old open unexpectedly succeeded");
    }
    const DWORD old_error = GetLastError();
    if (old_error != ERROR_SHARING_VIOLATION) throw_last_error("old open", old_error);
    std::cout << "Previous directory open reproduced ERROR_SHARING_VIOLATION (32)." << std::endl;
    update_shared_ancestor_traverse(directory, sid, SET_ACCESS);
    const DirectoryAcl granted(directory);
    if (!granted.has_traverse(sid) || granted.control != before.control ||
        !DirectoryAcl(child).matches(child_before)) throw std::runtime_error("incorrect grant");
    update_shared_ancestor_traverse(directory, sid, REVOKE_ACCESS);
    update_shared_ancestor_traverse(directory, sid, REVOKE_ACCESS);
    if (!DirectoryAcl(directory).matches(before) || !DirectoryAcl(child).matches(child_before))
      throw std::runtime_error("incorrect revoke");
  } catch (...) {
    CloseHandle(held);
    throw;
  }
  CloseHandle(held);
}

int wmain(int argc, wchar_t** argv) {
  if (argc != 2) return 64;
  try {
    PSID sid = derive_profile(L"OpenChords.Analysis.00000000-0000-4000-8000-000000000001");
    verify(fs::canonical(argv[1]), sid);
    FreeSid(sid);
    std::cout << "Grant and cleanup succeeded while the directory remained open." << std::endl;
    return 0;
  } catch (const std::exception& error) {
    std::cerr << error.what() << std::endl;
    return 1;
  }
}
