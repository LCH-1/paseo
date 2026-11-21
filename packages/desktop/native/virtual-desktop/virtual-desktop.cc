#include <windows.h>
#include <shobjidl.h>
#include <node_api.h>

#include <cstring>

namespace {

class VirtualDesktopManager {
 public:
  VirtualDesktopManager()
      : initialized_(SUCCEEDED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) {
    CoCreateInstance(CLSID_VirtualDesktopManager, nullptr, CLSCTX_INPROC_SERVER,
                     IID_PPV_ARGS(&manager_));
  }

  ~VirtualDesktopManager() {
    if (manager_) manager_->Release();
    if (initialized_) CoUninitialize();
  }

  IVirtualDesktopManager* get() const { return manager_; }

 private:
  bool initialized_;
  IVirtualDesktopManager* manager_ = nullptr;
};

HWND ReadWindow(napi_env env, napi_value value) {
  void* bytes = nullptr;
  size_t length = 0;
  if (napi_get_buffer_info(env, value, &bytes, &length) != napi_ok ||
      length != sizeof(HWND)) {
    return nullptr;
  }
  HWND window;
  std::memcpy(&window, bytes, sizeof(window));
  DWORD process = 0;
  if (!GetWindowThreadProcessId(window, &process) || process != GetCurrentProcessId()) {
    return nullptr;
  }
  return window;
}

napi_value GetDesktopId(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg, result;
  napi_get_null(env, &result);
  if (napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr) != napi_ok || argc != 1) {
    return result;
  }
  const HWND window = ReadWindow(env, arg);
  if (!window) return result;

  VirtualDesktopManager manager;
  GUID desktop;
  wchar_t text[39];
  if (manager.get() && SUCCEEDED(manager.get()->GetWindowDesktopId(window, &desktop)) &&
      desktop != GUID_NULL && StringFromGUID2(desktop, text, ARRAYSIZE(text)) > 0) {
    napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(text), 38, &result);
  }
  return result;
}

napi_value MoveToDesktop(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2], result;
  napi_get_boolean(env, false, &result);
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 2) {
    return result;
  }
  const HWND window = ReadWindow(env, args[0]);
  if (!window) return result;

  char16_t text[39];
  size_t length = 0;
  GUID desktop;
  if (napi_get_value_string_utf16(env, args[1], text, ARRAYSIZE(text), &length) != napi_ok ||
      length != 38 || FAILED(CLSIDFromString(reinterpret_cast<const wchar_t*>(text), &desktop))) {
    return result;
  }

  VirtualDesktopManager manager;
  if (manager.get()) {
    const auto moved = manager.get()->MoveWindowToDesktop(window, desktop);
    napi_get_boolean(env, SUCCEEDED(moved), &result);
  }
  return result;
}

napi_value Initialize(napi_env env, napi_value exports) {
  const napi_property_descriptor properties[] = {
      {"getDesktopId", nullptr, GetDesktopId, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"moveToDesktop", nullptr, MoveToDesktop, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, ARRAYSIZE(properties), properties);
  return exports;
}

}  // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Initialize)
