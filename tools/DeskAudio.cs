// Core Audio 的 per-app 音量（SMTC 拿不到这个）—— 被 media.ps1 用 Add-Type -Path 载入
//
// 踩过的坑（2026-11-10 实测）：
//   1. IAudioSessionControl2 在 C# 里无论「继承父接口」还是「重抄 14 个方法」，
//      `ctl as IAudioSessionControl2` 都返回 null（设备上 2 个会话、2 个都失败）。
//      —— 所以这里不靠 CLR 的 as，改成 Marshal.QueryInterface 拿接口指针，再 GetObjectForIUnknown。
//   2. 文件必须带 UTF-8 BOM：PS 5.1 读无 BOM 的 UTF-8 会按 GBK 解，中文注释变乱码还能忍，
//      但配合 here-string/引号就整段解析失败。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;

public class DeskAudioSession
{
  public int Pid;
  public string Name;
  public float Volume;
  public bool Muted;
}

public static class DeskAudio
{
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  class MMDeviceEnumeratorComObject { }

  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator
  {
    [PreserveSig]
    int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
    [PreserveSig]
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
  }

  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice
  {
    [PreserveSig]
    int Activate(ref Guid iid, int clsCtx, IntPtr activationParams,
      [MarshalAs(UnmanagedType.IUnknown)] out object iface);
  }

  [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionManager2
  {
    [PreserveSig]
    int GetAudioSessionControl(ref Guid audioSessionGuid, int flags, out IAudioSessionControl session);
    [PreserveSig]
    int GetSimpleAudioVolume(ref Guid audioSessionGuid, int flags, out ISimpleAudioVolume volume);
    [PreserveSig]
    int GetSessionEnumerator(out IAudioSessionEnumerator enumerator);
  }

  [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionEnumerator
  {
    [PreserveSig]
    int GetCount(out int count);
    [PreserveSig]
    int GetSession(int index, out IAudioSessionControl session);
  }

  [ComImport, Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionControl
  {
    [PreserveSig]
    int GetState(out int state);
    [PreserveSig]
    int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);
    [PreserveSig]
    int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string name, ref Guid eventContext);
    [PreserveSig]
    int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string path);
    [PreserveSig]
    int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string path, ref Guid eventContext);
    [PreserveSig]
    int GetGroupingParam(out Guid param);
    [PreserveSig]
    int SetGroupingParam(ref Guid param, ref Guid eventContext);
    [PreserveSig]
    int RegisterAudioSessionNotification(IntPtr newNotifications);
    [PreserveSig]
    int UnregisterAudioSessionNotification(IntPtr newNotifications);
  }

  // Control2 的 5 个方法，单独一张表（不靠 CLR 的接口继承）
  // ⚠️ 两个坑（2026-11-10 都踩过）：
  //    1. IID 必须是 bfb7ff88-7239-4fc9-8fa2-07c950be9c6d（以 audiopolicy.idl 为准），
  //       写错就一直是 E_NOINTERFACE；
  //    2. 必须把父接口那 9 个方法**按原顺序抄在最前面**，否则 vtable 偏移错，
  //       调 GetProcessId 会 AccessViolation（不是返回错误，是整个进程崩）。
  [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionControl2
  {
    [PreserveSig]
    int GetState(out int state);
    [PreserveSig]
    int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);
    [PreserveSig]
    int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string name, ref Guid eventContext);
    [PreserveSig]
    int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string path);
    [PreserveSig]
    int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string path, ref Guid eventContext);
    [PreserveSig]
    int GetGroupingParam(out Guid param);
    [PreserveSig]
    int SetGroupingParam(ref Guid param, ref Guid eventContext);
    [PreserveSig]
    int RegisterAudioSessionNotification(IntPtr newNotifications);
    [PreserveSig]
    int UnregisterAudioSessionNotification(IntPtr newNotifications);
    [PreserveSig]
    int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
    [PreserveSig]
    int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
    [PreserveSig]
    int GetProcessId(out uint pid);
    [PreserveSig]
    int IsSystemSoundsSession();
    [PreserveSig]
    int SetDuckingPreference(bool optOut);
  }

  [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface ISimpleAudioVolume
  {
    [PreserveSig]
    int SetMasterVolume(float level, ref Guid eventContext);
    [PreserveSig]
    int GetMasterVolume(out float level);
    [PreserveSig]
    int SetMute(bool mute, ref Guid eventContext);
    [PreserveSig]
    int GetMute(out bool mute);
  }

  [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioEndpointVolume
  {
    [PreserveSig] int RegisterControlChangeNotify(IntPtr p);
    [PreserveSig] int UnregisterControlChangeNotify(IntPtr p);
    [PreserveSig] int GetChannelCount(out int count);
    [PreserveSig] int SetMasterVolumeLevel(float level, ref Guid ctx);
    [PreserveSig] int SetMasterVolumeLevelScalar(float level, ref Guid ctx);
    [PreserveSig] int GetMasterVolumeLevel(out float level);
    [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
    [PreserveSig] int SetChannelVolumeLevel(uint ch, float level, ref Guid ctx);
    [PreserveSig] int SetChannelVolumeLevelScalar(uint ch, float level, ref Guid ctx);
    [PreserveSig] int GetChannelVolumeLevel(uint ch, out float level);
    [PreserveSig] int GetChannelVolumeLevelScalar(uint ch, out float level);
    [PreserveSig] int SetMute(bool mute, ref Guid ctx);
    [PreserveSig] int GetMute(out bool mute);
    [PreserveSig] int GetVolumeStepInfo(out uint step, out uint stepCount);
    [PreserveSig] int VolumeStepUp(ref Guid ctx);
    [PreserveSig] int VolumeStepDown(ref Guid ctx);
    [PreserveSig] int QueryHardwareSupport(out uint mask);
    [PreserveSig] int GetVolumeRange(out float min, out float max, out float inc);
  }

  const int CLSCTX_ALL = 23;
  const int eRender = 0;
  const int eMultimedia = 1;
  static Guid IID_IAudioSessionManager2 = new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
  static Guid IID_IAudioEndpointVolume = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
  static Guid IID_IAudioSessionControl2 = new Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D");
  static Guid IID_ISimpleAudioVolume = new Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8");

  public static int LastDeviceCount = 0;
  public static int LastQi = 0;
  public static int LastStateHr = 0;
  public static int LastState = -1;
  public static int LastSimpleQi = 0;

  static IAudioSessionManager2 GetManager()
  {
    var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
    IMMDevice device;
    int hr = enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia, out device);
    if (hr != 0) throw Marshal.GetExceptionForHR(hr);
    object mgr;
    var iid = IID_IAudioSessionManager2;
    hr = device.Activate(ref iid, CLSCTX_ALL, IntPtr.Zero, out mgr);
    if (hr != 0) throw Marshal.GetExceptionForHR(hr);
    return (IAudioSessionManager2)mgr;
  }

  static IAudioEndpointVolume GetEndpointVolume()
  {
    var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
    IMMDevice device;
    int hr = enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia, out device);
    if (hr != 0) throw Marshal.GetExceptionForHR(hr);
    object vol;
    var iid = IID_IAudioEndpointVolume;
    hr = device.Activate(ref iid, CLSCTX_ALL, IntPtr.Zero, out vol);
    if (hr != 0) throw Marshal.GetExceptionForHR(hr);
    return (IAudioEndpointVolume)vol;
  }

  // —— 系统主音量（不是 per-app）——
  public static float GetMasterVolume()
  {
    float v;
    var vol = GetEndpointVolume();
    Marshal.ThrowExceptionForHR(vol.GetMasterVolumeLevelScalar(out v));
    return v;
  }

  public static bool SetMasterVolume(float level)
  {
    var vol = GetEndpointVolume();
    var ctx = Guid.Empty;
    int hr = vol.SetMasterVolumeLevelScalar(Math.Max(0f, Math.Min(1f, level)), ref ctx);
    if (hr != 0) throw Marshal.GetExceptionForHR(hr);
    return true;
  }

  public static bool GetMasterMute()
  {
    bool m;
    var vol = GetEndpointVolume();
    Marshal.ThrowExceptionForHR(vol.GetMute(out m));
    return m;
  }

  public static bool SetMasterMute(bool mute)
  {
    var vol = GetEndpointVolume();
    var ctx = Guid.Empty;
    int hr = vol.SetMute(mute, ref ctx);
    if (hr != 0) throw Marshal.GetExceptionForHR(hr);
    return true;
  }

  static T Query<T>(object comObject, Guid iid) where T : class
  {
    IntPtr unk = Marshal.GetIUnknownForObject(comObject);
    try
    {
      IntPtr ptr;
      int hr = Marshal.QueryInterface(unk, ref iid, out ptr);
      if (hr != 0 || ptr == IntPtr.Zero) { LastQi = hr; return null; }
      try { return (T)Marshal.GetObjectForIUnknown(ptr); }
      finally { Marshal.Release(ptr); }
    }
    finally { Marshal.Release(unk); }
  }

  public static DeskAudioSession[] List()
  {
    var result = new List<DeskAudioSession>();
    var mgr = GetManager();
    IAudioSessionEnumerator sessions;
    int hr = mgr.GetSessionEnumerator(out sessions);
    if (hr != 0) throw Marshal.GetExceptionForHR(hr);
    int count;
    hr = sessions.GetCount(out count);
    if (hr != 0) throw Marshal.GetExceptionForHR(hr);
    LastDeviceCount = count;

    for (int i = 0; i < count; i++)
    {
      IAudioSessionControl ctl;
      if (sessions.GetSession(i, out ctl) != 0 || ctl == null) continue;

      if (i == 0)
      {
        int st;
        LastStateHr = ctl.GetState(out st);
        LastState = st;
        IntPtr unk0 = Marshal.GetIUnknownForObject(ctl);
        try
        {
          IntPtr sp;
          var iidSimple = IID_ISimpleAudioVolume;
          LastSimpleQi = Marshal.QueryInterface(unk0, ref iidSimple, out sp);
          if (sp != IntPtr.Zero) Marshal.Release(sp);
        }
        finally { Marshal.Release(unk0); }
      }

      // 关键：不用 `as`，用 QI 显式拿 Control2
      var ctl2 = Query<IAudioSessionControl2>(ctl, IID_IAudioSessionControl2);
      if (ctl2 == null) continue;

      uint pid;
      ctl2.GetProcessId(out pid);
      string name = "";
      try { if (pid > 0) name = Process.GetProcessById((int)pid).ProcessName; } catch { }

      float vol = 0; bool muted = false;
      var simple = Query<ISimpleAudioVolume>(ctl, IID_ISimpleAudioVolume);
      if (simple != null) { simple.GetMasterVolume(out vol); simple.GetMute(out muted); }

      result.Add(new DeskAudioSession { Pid = (int)pid, Name = name, Volume = vol, Muted = muted });
    }
    return result.ToArray();
  }

  public static bool SetVolume(string appKeyword, float level)
  {
    bool hit = false;
    var mgr = GetManager();
    IAudioSessionEnumerator sessions;
    if (mgr.GetSessionEnumerator(out sessions) != 0 || sessions == null) return false;
    int count;
    if (sessions.GetCount(out count) != 0) return false;

    for (int i = 0; i < count; i++)
    {
      IAudioSessionControl ctl;
      if (sessions.GetSession(i, out ctl) != 0 || ctl == null) continue;
      var ctl2 = Query<IAudioSessionControl2>(ctl, IID_IAudioSessionControl2);
      if (ctl2 == null) continue;
      uint pid;
      ctl2.GetProcessId(out pid);
      string name = "";
      try { if (pid > 0) name = Process.GetProcessById((int)pid).ProcessName; } catch { }
      if (string.IsNullOrEmpty(name)) continue;
      if (name.IndexOf(appKeyword, StringComparison.OrdinalIgnoreCase) < 0) continue;

      var simple = Query<ISimpleAudioVolume>(ctl, IID_ISimpleAudioVolume);
      if (simple == null) continue;
      var ctx = Guid.Empty;
      if (simple.SetMasterVolume(level, ref ctx) == 0) hit = true;
    }
    return hit;
  }
}
