// Windows service for the moments an ordinary program cannot reach: lock screen, administrator prompts, and before anyone has signed in.
//
//   service   runs as SYSTEM, never touches the network. Talks to SuiDesk.exe over a local pipe and starts the two below.
//   agent     one small SYSTEM process inside the user's session: takes pictures of the secure desktop and injects input.
//   host      a second service under its own powerless account. Runs SuiDesk.exe while nobody is signed in, so the part
//             that faces the network has no rights on this computer beyond what the pipe offers.
//
// Compiled with the C# compiler that is part of Windows (C# 5), so there is no runtime to ship.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

static class Program {
  public const string Name = "SuiDesk", HostName = "SuiDeskHost", Pipe = "SuiDesk.Service", Key = @"SOFTWARE\SuiDesk";
  public static readonly string Exe = Process.GetCurrentProcess().MainModule.FileName;
  /// <summary>resources\service\SuiDeskService.exe -> SuiDesk.exe</summary>
  public static readonly string App = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(Exe), @"..\..\SuiDesk.exe"));
  public static readonly string HostAccount = @"NT SERVICE\" + HostName;

  static int Main(string[] a) {
    string mode = a.Length > 0 ? a[0] : "";
    try {
      switch (mode) {
        case "service": ServiceBase.Run(new MainService()); return 0;
        case "host": ServiceBase.Run(new HostService()); return 0;
        case "agent": return Agent.Run(a[1], int.Parse(a[2]));
        case "install": Setup.Install(); return 0;
        case "stop": Setup.Stop(); return 0;
        case "close": Setup.Close(); return 0;
        case "uninstall": Setup.Uninstall(); return 0;
        case "enable": Setup.Enable(a[1]); return 0;
        default: Console.WriteLine("SuiDesk service " + Build.Version); return 1;
      }
    } catch (Exception e) { Log(mode + ": " + e); return 2; }
  }
  public static void Log(string m) { try { EventLog.WriteEntry(Name, m.Length > 8000 ? m.Substring(0, 8000) : m, EventLogEntryType.Information); } catch { } }
  public static RegistryKey Open(bool write) { return RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64).OpenSubKey(Key + @"\Machine", write); }
  public static string Read(string name) { using (RegistryKey k = Open(false)) return k == null ? null : k.GetValue(name) as string; }
}

// ---------- installation; every command here needs administrator rights ----------

static class Setup {
  static int Sc(string args) {
    using (Process p = Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "sc.exe"), args) { UseShellExecute = false, CreateNoWindow = true })) { p.WaitForExit(); return p.ExitCode; }
  }
  static void Must(string args) { int c = Sc(args); if (c != 0) throw new Exception("sc " + args + " -> " + c); }

  public static void Install() {
    // A service in a folder ordinary users can write to would hand them the whole computer.
    string safe = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles) + "\\";
    if (!Program.Exe.StartsWith(safe, StringComparison.OrdinalIgnoreCase)) throw new Exception("not below " + safe);
    try { if (!EventLog.SourceExists(Program.Name)) EventLog.CreateEventSource(Program.Name, "Application"); } catch { }
    using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64)) {
      hklm.CreateSubKey(Program.Key + @"\Proof").Close();
      using (RegistryKey k = hklm.CreateSubKey(Program.Key + @"\Machine")) {
        RegistrySecurity s = new RegistrySecurity();
        s.SetSecurityDescriptorSddlForm("D:P(A;OICI;KA;;;SY)(A;OICI;KA;;;BA)"); // holds a login and a key
        k.SetAccessControl(s);
      }
      // Lets the remote side press Ctrl+Alt+Del where Windows asks for it. Someone else's choice is left alone.
      using (RegistryKey p = hklm.CreateSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System"))
        if (p.GetValue("SoftwareSASGeneration") == null) { p.SetValue("SoftwareSASGeneration", 1, RegistryValueKind.DWord); using (RegistryKey k = Program.Open(true)) k.SetValue("OurSas", "1"); }
    }
    string bin = "binPath= \"\\\"" + Program.Exe + "\\\" ";
    foreach (string[] d in new[] {
      new[] { Program.Name, bin + "service\" start= auto obj= LocalSystem", "随控远程服务", "让锁屏、管理员窗口和登录前的画面也能远程操作，并负责自动更新。" },
      new[] { Program.HostName, bin + "host\" start= demand obj= \"" + Program.HostAccount + "\"", "随控登录前连接", "没有人登录 Windows 时保持可连接，由随控远程服务启动。" },
    }) {
      bool there = Sc("query " + d[0]) == 0;
      Must((there ? "config " : "create ") + d[0] + " " + d[1] + " DisplayName= \"" + d[2] + "\"");
      Sc("description " + d[0] + " \"" + d[3] + "\"");
    }
    Sc("failure " + Program.Name + " reset= 86400 actions= restart/2000/restart/10000/restart/60000");
    Must("start " + Program.Name);
  }
  static void StopOne(string name) {
    try { using (ServiceController c = new ServiceController(name)) { if (c.Status != ServiceControllerStatus.Stopped) { if (c.CanStop) c.Stop(); c.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromSeconds(20)); } } } catch { }
  }
  public static void Stop() { StopOne(Program.Name); StopOne(Program.HostName); }
  public static void Uninstall() {
    Stop();
    string host = null;
    try { host = new NTAccount(Program.HostAccount).Translate(typeof(SecurityIdentifier)).Value; } catch { }
    Sc("delete " + Program.HostName); Sc("delete " + Program.Name);
    using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64)) {
      if (Program.Read("OurSas") != null) using (RegistryKey p = hklm.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System", true)) p.DeleteValue("SoftwareSASGeneration", false);
      hklm.DeleteSubKeyTree(Program.Key, false);
    }
    try { Directory.Delete(Updater.Dir, true); } catch { }
    if (host != null) DropProfile(host);
    foreach (string left in new[] { // the account's picture, and the installer's copy of itself from when an update ran as SYSTEM
      Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), @"Microsoft\User Account Pictures\NT SERVICE+" + Program.HostName + ".dat"),
      Path.Combine(Environment.SystemDirectory, @"config\systemprofile\AppData\Local\suidesk-updater"),
    }) try { if (Directory.Exists(left)) Directory.Delete(left, true); else File.Delete(left); } catch { }
    try { ForgetStart(); } catch { }
    using (Process p = Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "netsh.exe"), "advfirewall firewall delete rule name=all program=\"" + Program.App + "\"") { UseShellExecute = false, CreateNoWindow = true })) p.WaitForExit(15000);
    try { EventLog.DeleteEventSource(Program.Name); } catch { }
  }
  /// <summary>Windows made a user folder for the stand-in's account the first time it ran, and keeps its registry part loaded until the next restart.</summary>
  static void DropProfile(string sid) {
    int code = 0;
    for (int i = 0; i < 10 && Native.HasProfile(sid); i++) {
      if (Native.DeleteProfileW(sid, null, null)) return;
      code = Marshal.GetLastWin32Error();
      // Nothing of the account runs any more and its service is gone, so nobody misses it.
      if (i > 1) Native.Unload(sid);
      Thread.Sleep(500);
    }
    if (Native.HasProfile(sid)) Program.Log("folder of the service account was not removed: " + code);
  }
  /// <summary>For the installer, where it cannot end the program itself.</summary>
  public static void Close() {
    foreach (Process p in Process.GetProcessesByName("SuiDesk")) try { if (string.Equals(p.MainModule.FileName, Program.App, StringComparison.OrdinalIgnoreCase)) { p.Kill(); p.WaitForExit(5000); } } catch { }
  }
  /// <summary>"Start with Windows", which every user switches on for themselves. Only those signed in can be reached.</summary>
  static void ForgetStart() {
    const string at = @"\Software\Microsoft\Windows\CurrentVersion\";
    foreach (string user in Registry.Users.GetSubKeyNames()) try {
      using (RegistryKey run = Registry.Users.OpenSubKey(user + at + "Run", true)) {
        if (run == null) continue;
        foreach (string n in run.GetValueNames()) {
          string v = run.GetValue(n) as string;
          if (v == null || v.IndexOf(Program.App, StringComparison.OrdinalIgnoreCase) < 0) continue;
          run.DeleteValue(n, false);
          using (RegistryKey ok = Registry.Users.OpenSubKey(user + at + @"Explorer\StartupApproved\Run", true)) if (ok != null) ok.DeleteValue(n, false);
        }
      }
    } catch (System.Security.SecurityException) { } catch (UnauthorizedAccessException) { }
  }
  /// <summary>Whose settings are used while nobody is signed in. Needs an administrator, so a program running as a normal user cannot switch it on by itself.</summary>
  public static void Enable(string sid) {
    sid = new SecurityIdentifier(sid).Value;
    using (RegistryKey k = Program.Open(true)) { if ((k.GetValue("Owner") as string) != sid) k.DeleteValue("Config", false); k.SetValue("Owner", sid); }
  }
}

// ---------- the SYSTEM service ----------

class Client {
  public NamedPipeServerStream Pipe; public int Pid, Session; public string Sid; public bool Hosting, Machine; public int Quiet; public Process Agent;
  readonly object gate = new object();
  public void Send(object o) {
    byte[] b = Encoding.UTF8.GetBytes(new JavaScriptSerializer { MaxJsonLength = 1 << 20 }.Serialize(o) + "\n");
    lock (gate) try { Pipe.Write(b, 0, b.Length); } catch { }
  }
}

class MainService : ServiceBase {
  readonly List<Client> clients = new List<Client>();
  readonly object gate = new object();
  readonly AutoResetEvent changed = new AutoResetEvent(false);
  readonly IntPtr job = Native.KillJob();
  SecurityIdentifier hostSid;
  volatile bool stopping;
  DateTime hostNotBefore = DateTime.MinValue;

  public MainService() { ServiceName = Program.Name; CanHandleSessionChangeEvent = true; CanShutdown = true; }
  protected override void OnStart(string[] args) {
    hostSid = (SecurityIdentifier)new NTAccount(Program.HostAccount).Translate(typeof(SecurityIdentifier));
    new Thread(Listen) { IsBackground = true }.Start();
    new Thread(Decide) { IsBackground = true }.Start();
    new Thread(Updater.Relaunch) { IsBackground = true }.Start();
  }
  protected override void OnStop() { stopping = true; changed.Set(); StopHost(); }
  protected override void OnShutdown() { stopping = true; }
  protected override void OnSessionChange(SessionChangeDescription d) {
    // Another user came to the front: the picture has to come from there now. The client asks for a new agent when its pipe breaks.
    uint now = Native.WTSGetActiveConsoleSessionId();
    lock (gate) foreach (Client c in clients) if (c.Machine && c.Agent != null) try { if (c.Agent.SessionId != now) c.Agent.Kill(); } catch { }
    changed.Set();
  }

  void Listen() {
    // Everyone signed in here may connect; who gets an answer is decided by what program is asking (see Accept).
    const string acl = "D:P(D;;GA;;;NU)(A;;GA;;;SY)(A;;GRGW;;;AU)";
    bool first = true;
    while (!stopping) {
      NamedPipeServerStream p;
      try { p = Native.Pipe(Program.Pipe, acl, 255, first); first = false; p.WaitForConnection(); }
      catch (Exception e) { Program.Log("pipe: " + e.Message); Thread.Sleep(1000); continue; }
      new Thread(() => Accept(p)) { IsBackground = true }.Start();
    }
  }

  void Accept(NamedPipeServerStream p) {
    Client c = new Client { Pipe = p };
    IntPtr proc = IntPtr.Zero;
    try {
      if (!Native.GetNamedPipeClientProcessId(p.SafePipeHandle, out c.Pid)) return;
      proc = Native.OpenProcess(0x1000 | 0x100000, false, c.Pid); // held open, so the number cannot be reused by another program
      if (!string.Equals(Native.ImagePath(proc), Program.App, StringComparison.OrdinalIgnoreCase)) return;
      Native.ProcessIdToSessionId(c.Pid, out c.Session);
      c.Sid = Native.UserSid(proc).Value;
      c.Machine = c.Session == 0 && c.Sid == hostSid.Value;
      if (c.Session == 0 && !c.Machine) return;
      lock (gate) clients.Add(c);
      using (StreamReader r = new StreamReader(p, Encoding.UTF8, false, 65536, true)) {
        string line;
        while ((line = r.ReadLine()) != null) {
          if (line.Length > 200000) return;
          try { Handle(c, new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(line)); }
          catch (Exception e) { Program.Log("request: " + e.Message); c.Send(new { t = "error", message = e.Message }); }
        }
      }
    } catch (IOException) { }
    catch (Exception e) { Program.Log("client: " + e); }
    finally {
      lock (gate) clients.Remove(c);
      if (c.Hosting) hostNotBefore = DateTime.UtcNow.AddSeconds(5); // it may only be restarting
      EndAgent(c);
      p.Dispose(); if (proc != IntPtr.Zero) Native.CloseHandle(proc);
      changed.Set();
    }
  }
  static void EndAgent(Client c) { Process a = c.Agent; c.Agent = null; if (a != null) try { a.Kill(); } catch { } }

  static string Str(Dictionary<string, object> m, string k) { object v; return m.TryGetValue(k, out v) ? v as string : null; }
  bool Owner(Client c) { return !c.Machine && c.Sid == Program.Read("Owner"); }

  void Handle(Client c, Dictionary<string, object> m) {
    switch (Str(m, "op")) {
      case "alive": c.Quiet = 0; return;
      case "hello": {
        // Only this service can write here, which tells the program it is not talking to an impostor.
        string nonce = Str(m, "nonce") ?? "";
        if (nonce.Length < 16 || nonce.Length > 64 || !nonce.All(char.IsLetterOrDigit)) throw new Exception("nonce");
        using (RegistryKey k = Registry.LocalMachine.OpenSubKey(Program.Key + @"\Proof", true)) {
          foreach (string old in k.GetValueNames()) if (k.ValueCount > 20) k.DeleteValue(old, false);
          k.SetValue(nonce, c.Pid.ToString());
        }
        c.Send(new { t = "hello", version = Build.Version, sid = c.Sid, machine = c.Machine, unattended = Owner(c), config = c.Machine ? Program.Read("Config") : null });
        return;
      }
      case "hosting": // the signed-in user's own SuiDesk takes over; both would be the same computer to the server
        c.Hosting = (bool)m["on"] && Owner(c);
        if (c.Hosting) StopHost(); else hostNotBefore = DateTime.UtcNow.AddSeconds(1);
        c.Send(new { t = "hosting" }); changed.Set();
        return;
      case "status": c.Send(new { t = "status", unattended = Owner(c) }); return;
      case "config": {
        string data = Str(m, "data");
        if (!Owner(c) || data == null || data.Length > 100000) throw new Exception("config refused");
        using (RegistryKey k = Program.Open(true)) k.SetValue("Config", data);
        c.Send(new { t = "config" }); changed.Set();
        return;
      }
      case "off":
        if (!Owner(c)) return;
        using (RegistryKey k = Program.Open(true)) { k.DeleteValue("Owner", false); k.DeleteValue("Config", false); }
        StopHost(); c.Send(new { t = "status", unattended = false });
        return;
      case "agent": {
        EndAgent(c);
        int session = c.Machine ? (int)Native.WTSGetActiveConsoleSessionId() : c.Session;
        if (session < 0) throw new Exception("no session");
        string name = "SuiDesk.Agent." + Guid.NewGuid().ToString("N") + Guid.NewGuid().ToString("N");
        c.Agent = Native.StartAsSystem(session, "\"" + Program.Exe + "\" agent " + name + " " + c.Pid, job);
        c.Send(new { t = "agent", pipe = name });
        return;
      }
      case "no-agent": EndAgent(c); return;
      case "sas": Native.SendSAS(false); return;
      case "update":
        Updater.Run(Str(m, "manifest"), Str(m, "sig"), Str(m, "file"), () => { stopping = true; StopHost(); lock (gate) return clients.Where(x => !x.Machine).Select(x => x.Session).Distinct().ToArray(); }, o => c.Send(o));
        return;
    }
  }

  // The other service runs exactly while it is wanted and the owner's own program is not there.
  void Decide() {
    while (!stopping) {
      Watch();
      try {
        bool hosting; lock (gate) hosting = clients.Any(c => c.Hosting);
        bool want = !hosting && DateTime.UtcNow >= hostNotBefore && Wanted();
        using (ServiceController s = new ServiceController(Program.HostName)) {
          if (want && s.Status == ServiceControllerStatus.Stopped) s.Start();
          else if (!want && s.Status == ServiceControllerStatus.Running) StopHost();
        }
      } catch (Exception e) { Program.Log("decide: " + e.Message); Thread.Sleep(5000); }
      changed.WaitOne(1500);
    }
  }
  /// <summary>The stand-in runs where nobody sees it hang. Counting rounds instead of time keeps sleep from looking like a hang.</summary>
  readonly Stopwatch round = Stopwatch.StartNew();
  void Watch() {
    if (round.ElapsedMilliseconds < 1000) return; // woken up early
    round.Restart();
    lock (gate) foreach (Client c in clients) {
      if (!c.Machine || ++c.Quiet < 60) continue; // from the moment it connects: it may hang before it ever said anything
      c.Quiet = 0;
      Program.Log("the stand-in hangs, restarting it");
      try { Process.GetProcessById((int)c.Pid).Kill(); } catch (Exception e) { Program.Log("restart: " + e.Message); }
    }
  }
  static bool Wanted() {
    string c = Program.Read("Config");
    if (Program.Read("Owner") == null || c == null) return false;
    try { object on; return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(c).TryGetValue("on", out on) && true.Equals(on); } catch { return false; }
  }
  static void StopHost() {
    try { using (ServiceController s = new ServiceController(Program.HostName)) if (s.Status != ServiceControllerStatus.Stopped) { try { s.Stop(); } catch (InvalidOperationException) { } s.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromSeconds(10)); } }
    catch (Exception e) { Program.Log("stop host: " + e.Message); }
  }
}

/// <summary>Keeps SuiDesk.exe running under this service's own account; ends it together with the service.</summary>
class HostService : ServiceBase {
  readonly IntPtr job = Native.KillJob();
  volatile bool stopping; Process app;
  public HostService() { ServiceName = Program.HostName; }
  protected override void OnStart(string[] args) {
    new Thread(() => {
      while (!stopping) {
        try {
          app = Process.Start(new ProcessStartInfo(Program.App, "--machine-host --disable-gpu") { UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(Program.App) });
          Native.AssignProcessToJobObject(job, app.Handle);
          app.WaitForExit();
        } catch (Exception e) { Program.Log("host: " + e.Message); }
        if (!stopping) Thread.Sleep(4000);
      }
    }) { IsBackground = true }.Start();
  }
  protected override void OnStop() { stopping = true; try { app.Kill(); } catch { } Native.CloseHandle(job); }
}

// ---------- updates: only what the publisher signed, and only forward ----------

static class Updater {
  public static readonly string Dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "SuiDesk Update");
  static int running;

  public static void Run(string manifest, string sig, string file, Func<int[]> closing, Action<object> tell) {
    if (Interlocked.Exchange(ref running, 1) != 0) return;
    try {
      if (!Signed(Encoding.UTF8.GetBytes(manifest), Convert.FromBase64String(sig))) throw new Exception("signature");
      Dictionary<string, object> m = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(manifest);
      if ((string)m["product"] != "suidesk-win" || new Version((string)m["version"]) <= new Version(Build.Version)) throw new Exception("not newer");
      Directory.CreateDirectory(Dir);
      string exe = Path.Combine(Dir, "setup.exe");
      // Checked on our own copy, in a folder nobody else can write to, and kept locked until it runs.
      using (FileStream from = File.OpenRead(file)) using (FileStream to = File.Create(exe)) from.CopyTo(to);
      using (FileStream f = new FileStream(exe, FileMode.Open, FileAccess.Read, FileShare.Read)) {
        using (SHA256 h = SHA256.Create()) if (BitConverter.ToString(h.ComputeHash(f)).Replace("-", "").ToLowerInvariant() != (string)m["sha256"]) throw new Exception("hash");
        tell(new { t = "updating" });
        int[] sessions = closing();
        using (RegistryKey k = Program.Open(true)) k.SetValue("Relaunch", string.Join(",", sessions));
        foreach (Process p in Process.GetProcessesByName("SuiDesk")) try { if (p.WaitForExit(3000)) continue; if (string.Equals(p.MainModule.FileName, Program.App, StringComparison.OrdinalIgnoreCase)) p.Kill(); } catch { }
        Program.Log("updating to " + m["version"]);
        Process.Start(new ProcessStartInfo(exe, "/S --updated") { UseShellExecute = false, WorkingDirectory = Dir });
      }
    } catch (Exception e) { running = 0; Program.Log("update refused: " + e.Message); tell(new { t = "update-failed", message = e.Message }); }
  }
  static bool Signed(byte[] data, byte[] sig) {
    byte[] pub = Convert.FromBase64String(Build.UpdateKey); // 0x04 || X || Y
    byte[] blob = new byte[72];
    Encoding.ASCII.GetBytes("ECS1").CopyTo(blob, 0); blob[4] = 32; Array.Copy(pub, 1, blob, 8, 64);
    using (CngKey k = CngKey.Import(blob, CngKeyBlobFormat.EccPublicBlob)) using (ECDsaCng e = new ECDsaCng(k)) { e.HashAlgorithm = CngAlgorithm.Sha256; return e.VerifyData(data, sig); }
  }
  /// <summary>After an update the new version puts the program back where it was running.</summary>
  public static void Relaunch() {
    try {
      string s = Program.Read("Relaunch");
      if (s == null) return;
      using (RegistryKey k = Program.Open(true)) k.DeleteValue("Relaunch", false);
      foreach (string x in s.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries)) Native.StartAsUser(int.Parse(x), "\"" + Program.App + "\" --hidden --updated");
      File.Delete(Path.Combine(Dir, "setup.exe"));
    } catch (Exception e) { Program.Log("relaunch: " + e.Message); }
  }
}

// ---------- inside the session ----------

static class Agent {
  static NamedPipeServerStream pipe;
  static readonly object sending = new object();
  static readonly SemaphoreSlim ready = new SemaphoreSlim(1);
  static volatile bool capture, full; static volatile int fps = 15; static volatile string note = "";

  public static int Run(string name, int client) {
    Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); // real pixels on every monitor
    IntPtr proc = Native.OpenProcess(0x1000 | 0x100000, false, client);
    string sid = Native.UserSid(proc).Value;
    pipe = Native.Pipe(name, "D:P(D;;GA;;;NU)(A;;GA;;;SY)(A;;GRGW;;;" + sid + ")", 1, true);
    System.Threading.Timer late = new System.Threading.Timer(_ => { if (!pipe.IsConnected) Environment.Exit(3); }, null, 10000, Timeout.Infinite);
    pipe.WaitForConnection();
    int pid;
    if (!Native.GetNamedPipeClientProcessId(pipe.SafePipeHandle, out pid) || pid != client) return 4;
    new Thread(Watch) { IsBackground = true }.Start();
    new Thread(Capture) { IsBackground = true }.Start();
    Thread b = new Thread(Banner) { IsBackground = true }; b.SetApartmentState(ApartmentState.STA); b.Start();
    try { Read(); } catch (IOException) { } catch (ObjectDisposedException) { }
    GC.KeepAlive(late);
    Environment.Exit(0);
    return 0;
  }

  static void Send(byte type, byte[] head, byte[] body, int n) {
    byte[] h = new byte[5 + (head == null ? 0 : head.Length)];
    BitConverter.GetBytes(h.Length - 4 + n).CopyTo(h, 0); h[4] = type; if (head != null) head.CopyTo(h, 5);
    lock (sending) try { pipe.Write(h, 0, h.Length); pipe.Write(body, 0, n); } catch { Environment.Exit(0); }
  }
  static void Tell(object o) { byte[] b = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(o)); Send(1, null, b, b.Length); }

  // app -> agent: [u32 length][u8 type][payload]
  static void Read() {
    Desk desk = new Desk();
    BinaryReader r = new BinaryReader(pipe);
    while (true) {
      int n = r.ReadInt32(); byte type = r.ReadByte();
      if (n < 1 || n > 65536) return;
      byte[] d = r.ReadBytes(n - 1);
      if (d.Length != n - 1) return;
      switch (type) {
        case 1: Input(desk, d); break;
        case 2: ready.Release(); break;
        case 3: {
          Dictionary<string, object> m = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(d));
          object v;
          if (m.TryGetValue("capture", out v)) { fps = Math.Max(1, Math.Min(60, (int)m["fps"])); full = true; capture = (bool)v; if (ready.CurrentCount == 0) ready.Release(); }
          if (m.TryGetValue("note", out v)) note = (string)v ?? "";
          if (m.ContainsKey("lock")) Native.LockWorkStation();
          break;
        }
      }
    }
  }

  /// <summary>Events of five int32: {0,x,y,-,-} go to pixel, {1,dx,dy,data,flags} mouse, {2,scan,flags,-,-} key.</summary>
  static void Input(Desk desk, byte[] d) {
    int n = d.Length / 20;
    if (n == 0 || n > 512) return;
    Native.INPUT[] list = new Native.INPUT[n];
    int vx = Native.GetSystemMetrics(76), vy = Native.GetSystemMetrics(77), vw = Native.GetSystemMetrics(78), vh = Native.GetSystemMetrics(79);
    for (int i = 0; i < n; i++) {
      int o = i * 20, k = BitConverter.ToInt32(d, o), a = BitConverter.ToInt32(d, o + 4), b = BitConverter.ToInt32(d, o + 8), c = BitConverter.ToInt32(d, o + 12), f = BitConverter.ToInt32(d, o + 16);
      if (k == 2) { list[i].type = 1; list[i].u.ki.scan = (ushort)a; list[i].u.ki.flags = (uint)b; continue; }
      if (k == 0) { a = (int)Math.Floor((a - vx + 0.5) * 65536 / vw); b = (int)Math.Floor((b - vy + 0.5) * 65536 / vh); c = 0; f = 0xC001; }
      list[i].u.mi.dx = a; list[i].u.mi.dy = b; list[i].u.mi.data = c; list[i].u.mi.flags = (uint)f;
    }
    desk.Follow();
    Native.SendInput(n, list, Marshal.SizeOf(typeof(Native.INPUT)));
  }

  /// <summary>Tells the app when Windows switches between the normal and the protected desktop, and what monitors there are.</summary>
  static void Watch() {
    string last = null, seen = null;
    while (true) {
      string now = Desk.Current();
      if (now != "" && now != last) { last = now; Tell(new { t = "desktop", secure = now != "Default", name = now }); }
      List<object> l = new List<object>();
      foreach (Native.Mon m in Native.Monitors()) l.Add(new { name = m.Name, x = m.R.Left, y = m.R.Top, w = m.R.Right - m.R.Left, h = m.R.Bottom - m.R.Top, primary = m.Primary });
      string s = new JavaScriptSerializer().Serialize(l);
      if (l.Count > 0 && s != seen) { seen = s; Tell(new { t = "monitors", list = l }); }
      Thread.Sleep(80);
    }
  }

  static unsafe void Capture() {
    Desk desk = new Desk();
    int w = 0, h = 0; IntPtr dc = IntPtr.Zero, bmp = IntPtr.Zero, old = IntPtr.Zero, bits = IntPtr.Zero;
    uint[] prev = null; byte[] pack = null;
    Stopwatch clock = Stopwatch.StartNew();
    while (true) {
      if (!capture) { Thread.Sleep(20); continue; }
      long start = clock.ElapsedMilliseconds;
      ready.Wait(3000);
      desk.Follow();
      Native.Mon m = Native.Monitors().FirstOrDefault(x => x.Primary);
      IntPtr screen = m == null ? IntPtr.Zero : Native.GetDC(IntPtr.Zero);
      bool sent = false;
      if (screen != IntPtr.Zero) {
        int nw = m.R.Right - m.R.Left, nh = m.R.Bottom - m.R.Top;
        if (nw != w || nh != h || dc == IntPtr.Zero) {
          if (dc != IntPtr.Zero) { Native.SelectObject(dc, old); Native.DeleteObject(bmp); Native.DeleteDC(dc); }
          w = nw; h = nh; dc = Native.CreateCompatibleDC(screen);
          Native.BITMAPINFO bi = new Native.BITMAPINFO { size = 40, width = w, height = -h, planes = 1, bits = 32 };
          bmp = Native.CreateDIBSection(screen, ref bi, 0, out bits, IntPtr.Zero, 0); old = Native.SelectObject(dc, bmp);
          prev = new uint[w * h]; pack = new byte[w * h * 4]; full = true;
        }
        bool ok = Native.BitBlt(dc, 0, 0, w, h, screen, m.R.Left, m.R.Top, 0x40CC0020);
        Native.ReleaseDC(IntPtr.Zero, screen);
        if (ok) {
          Native.DrawCursor(dc, m.R.Left, m.R.Top);
          Native.GdiFlush();
          // Only the rectangle that changed is sent.
          int top = 0, bottom = h - 1, left = 0, right = w - 1; uint* p = (uint*)bits;
          if (full) full = false;
          else fixed (uint* q = prev) {
            while (top < h && Same(p + (long)top * w, q + (long)top * w, w)) top++;
            if (top < h) {
              while (Same(p + (long)bottom * w, q + (long)bottom * w, w)) bottom--;
              left = w; right = 0;
              for (int y = top; y <= bottom; y++) {
                uint* a = p + (long)y * w; uint* b = q + (long)y * w;
                int x = 0; while (x < left && a[x] == b[x]) x++; left = x;
                x = w - 1; while (x > right && a[x] == b[x]) x--; right = Math.Max(right, x);
              }
              if (right < left) right = left;
            }
          }
          if (top < h) {
            int rw = right - left + 1, rh = bottom - top + 1;
            fixed (uint* q = prev) fixed (byte* o8 = pack) {
              uint* o = (uint*)o8;
              for (int y = top; y <= bottom; y++) {
                uint* a = p + (long)y * w; uint* b = q + (long)y * w;
                for (int x = left; x <= right; x++) { uint v = a[x]; b[x] = v; *o++ = 0xFF000000 | (v & 0xFF00) | ((v & 0xFF) << 16) | ((v >> 16) & 0xFF); }
              }
            }
            byte[] head = new byte[24]; int i = 0;
            foreach (int v in new[] { w, h, left, top, rw, rh }) { BitConverter.GetBytes(v).CopyTo(head, i); i += 4; }
            Send(2, head, pack, rw * rh * 4); sent = true;
          }
        }
      }
      if (!sent && ready.CurrentCount == 0) ready.Release(); // nothing went out, so nothing will be confirmed
      int rest = (int)(1000 / fps - (clock.ElapsedMilliseconds - start));
      Thread.Sleep(Math.Max(2, rest));
    }
  }
  static unsafe bool Same(uint* a, uint* b, int n) {
    ulong* x = (ulong*)a, y = (ulong*)b; int k = n / 2;
    for (int i = 0; i < k; i++) if (x[i] != y[i]) return false;
    return (n & 1) == 0 || a[n - 1] == b[n - 1];
  }

  /// <summary>Whoever sits at the computer sees that it is being controlled, also when their own SuiDesk is not running.</summary>
  static void Banner() {
    while (true) {
      while (note == "" || Desk.Current() != "Default") Thread.Sleep(300);
      if (!new Desk().Follow()) { Thread.Sleep(300); continue; }
      using (Form f = new Note()) {
        Label l = new Label { AutoSize = true, ForeColor = Color.White, Location = new Point(12, 11), Font = new Font("Microsoft YaHei UI", 9f), Text = note };
        Button b = new Button { Text = "断开", FlatStyle = FlatStyle.Flat, ForeColor = Color.White, BackColor = Color.FromArgb(190, 50, 50), Size = new Size(64, 28), Font = l.Font };
        b.FlatAppearance.BorderSize = 0; b.Click += (s, e) => Tell(new { t = "kick" });
        f.Controls.Add(l); f.Controls.Add(b);
        Action place = () => { b.Location = new Point(l.Right + 14, 6); f.ClientSize = new Size(b.Right + 8, 40); Rectangle a = Screen.PrimaryScreen.WorkingArea; f.Location = new Point(a.Right - f.Width - 16, a.Bottom - f.Height - 16); };
        System.Windows.Forms.Timer t = new System.Windows.Forms.Timer { Interval = 300 };
        t.Tick += (s, e) => { if (note == "") f.Close(); else if (l.Text != note) { l.Text = note; place(); } };
        f.Load += (s, e) => { place(); Native.SetWindowDisplayAffinity(f.Handle, 0x11); t.Start(); };
        Application.Run(f);
        t.Dispose();
      }
    }
  }
  class Note : Form {
    public Note() { FormBorderStyle = FormBorderStyle.None; ShowInTaskbar = false; TopMost = true; StartPosition = FormStartPosition.Manual; BackColor = Color.FromArgb(24, 28, 38); AutoScaleMode = AutoScaleMode.None; }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams { get { CreateParams p = base.CreateParams; p.ExStyle |= 0x08000088; return p; } } // no-activate, tool window, topmost
  }
}

/// <summary>Keeps the calling thread on whichever desktop currently receives input.</summary>
class Desk {
  IntPtr held = IntPtr.Zero; string name = null;
  static string NameOf(IntPtr d) { byte[] b = new byte[256]; int n; return Native.GetUserObjectInformation(d, 2, b, b.Length, out n) ? Encoding.Unicode.GetString(b, 0, Math.Max(0, n - 2)) : ""; }
  public static string Current() { IntPtr d = Native.OpenInputDesktop(0, false, 1); if (d == IntPtr.Zero) return ""; string n = NameOf(d); Native.CloseDesktop(d); return n; }
  public bool Follow() {
    IntPtr d = Native.OpenInputDesktop(0, false, 0x10000000);
    if (d == IntPtr.Zero) return false;
    string n = NameOf(d);
    if (n == name || !Native.SetThreadDesktop(d)) { Native.CloseDesktop(d); return n == name; }
    if (held != IntPtr.Zero) Native.CloseDesktop(held);
    held = d; name = n;
    return true;
  }
}

static class Native {
  [StructLayout(LayoutKind.Sequential)] public struct MOUSE { public int dx, dy, data; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] public struct KEY { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] public struct UNION { [FieldOffset(0)] public MOUSE mi; [FieldOffset(0)] public KEY ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public UNION u; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct MONITORINFO { public int size; public RECT r, work; public uint flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string name; }
  [StructLayout(LayoutKind.Sequential)] public struct BITMAPINFO { public int size, width, height; public short planes, bits; public int compression, image, xp, yp, used, important, color; }
  [StructLayout(LayoutKind.Sequential)] struct CURSORINFO { public int size, flags; public IntPtr cursor; public int x, y; }
  [StructLayout(LayoutKind.Sequential)] struct ICONINFO { public bool icon; public int x, y; public IntPtr mask, color; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO { public int cb; public string r1, desktop, title; public int x, y, xs, ys, xc, yc, fill, flags; public short show, cb2; public IntPtr r2, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] struct PROCINFO { public IntPtr process, thread; public int pid, tid; }
  [StructLayout(LayoutKind.Sequential)] struct SECATTR { public int size; public IntPtr sd; public bool inherit; }
  [StructLayout(LayoutKind.Sequential)] struct JOBLIMIT { public long a, b; public uint flags; public UIntPtr c, d; public uint e; public UIntPtr f; public uint g, h; public ulong i1, i2, i3, i4, i5, i6; public UIntPtr m1, m2, m3, m4; }
  public class Mon { public string Name; public RECT R; public bool Primary; }
  delegate bool MonProc(IntPtr m, IntPtr dc, ref RECT r, IntPtr d);

  [DllImport("user32")] public static extern int GetSystemMetrics(int i);
  [DllImport("user32")] public static extern uint SendInput(int n, INPUT[] l, int size);
  [DllImport("user32")] public static extern bool LockWorkStation();
  [DllImport("user32")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint f, bool inherit, uint access);
  [DllImport("user32", SetLastError = true)] public static extern bool SetThreadDesktop(IntPtr d);
  [DllImport("user32")] public static extern bool CloseDesktop(IntPtr d);
  [DllImport("user32", CharSet = CharSet.Unicode, EntryPoint = "GetUserObjectInformationW")] public static extern bool GetUserObjectInformation(IntPtr h, int i, byte[] b, int n, out int need);
  [DllImport("user32")] public static extern IntPtr GetDC(IntPtr w);
  [DllImport("user32")] public static extern int ReleaseDC(IntPtr w, IntPtr dc);
  [DllImport("user32")] public static extern bool SetWindowDisplayAffinity(IntPtr w, uint a);
  [DllImport("user32")] static extern bool GetCursorInfo(ref CURSORINFO c);
  [DllImport("user32")] static extern bool GetIconInfo(IntPtr i, out ICONINFO o);
  [DllImport("user32")] static extern bool DrawIconEx(IntPtr dc, int x, int y, IntPtr i, int w, int h, int step, IntPtr b, int f);
  [DllImport("user32")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr r, MonProc p, IntPtr d);
  [DllImport("user32", CharSet = CharSet.Unicode, EntryPoint = "GetMonitorInfoW")] static extern bool GetMonitorInfo(IntPtr m, ref MONITORINFO i);
  [DllImport("gdi32")] public static extern IntPtr CreateCompatibleDC(IntPtr dc);
  [DllImport("gdi32")] public static extern IntPtr CreateDIBSection(IntPtr dc, ref BITMAPINFO b, uint u, out IntPtr bits, IntPtr s, uint o);
  [DllImport("gdi32")] public static extern IntPtr SelectObject(IntPtr dc, IntPtr o);
  [DllImport("gdi32")] public static extern bool DeleteObject(IntPtr o);
  [DllImport("gdi32")] public static extern bool DeleteDC(IntPtr dc);
  [DllImport("gdi32")] public static extern bool BitBlt(IntPtr d, int x, int y, int w, int h, IntPtr s, int sx, int sy, int op);
  [DllImport("gdi32")] public static extern bool GdiFlush();
  [DllImport("sas")] public static extern void SendSAS(bool asUser);
  [DllImport("kernel32")] public static extern uint WTSGetActiveConsoleSessionId();
  [DllImport("kernel32", SetLastError = true)] public static extern bool GetNamedPipeClientProcessId(SafePipeHandle p, out int pid);
  [DllImport("kernel32", SetLastError = true)] public static extern bool ProcessIdToSessionId(int pid, out int s);
  [DllImport("kernel32", SetLastError = true)] public static extern IntPtr OpenProcess(uint a, bool i, int pid);
  [DllImport("kernel32")] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageNameW(IntPtr p, int f, StringBuilder b, ref int n);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern SafePipeHandle CreateNamedPipeW(string n, uint open, uint mode, int max, int o, int i, int t, ref SECATTR a);
  [DllImport("kernel32", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr a, string n);
  [DllImport("kernel32")] static extern bool SetInformationJobObject(IntPtr j, int c, ref JOBLIMIT l, int n);
  [DllImport("kernel32")] public static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("advapi32", SetLastError = true)] static extern bool OpenProcessToken(IntPtr p, uint a, out IntPtr t);
  [DllImport("advapi32", SetLastError = true)] static extern bool DuplicateTokenEx(IntPtr t, uint a, IntPtr s, int il, int type, out IntPtr n);
  [DllImport("advapi32", SetLastError = true)] static extern bool SetTokenInformation(IntPtr t, int c, ref int v, int n);
  [DllImport("advapi32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessAsUserW(IntPtr t, string app, StringBuilder cmd, IntPtr a, IntPtr b, bool inherit, uint flags, IntPtr env, string dir, ref STARTUPINFO si, out PROCINFO pi);
  [DllImport("advapi32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string s, int rev, out IntPtr sd, IntPtr n);
  [DllImport("wtsapi32", SetLastError = true)] static extern bool WTSQueryUserToken(int s, out IntPtr t);
  [DllImport("userenv", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool DeleteProfileW(string sid, string path, string computer);
  [StructLayout(LayoutKind.Sequential)] struct NTNAME { public ushort len, max; public IntPtr text; }
  [StructLayout(LayoutKind.Sequential)] struct OBJECT { public int size; public IntPtr root, name; public uint flags; public IntPtr sd, qos; }
  [DllImport("ntdll")] static extern int NtUnloadKey2(ref OBJECT key, uint flags);
  [DllImport("ntdll")] static extern int RtlAdjustPrivilege(int privilege, bool on, bool thread, out bool was);
  /// <summary>Lets go of a user's part of the registry although somebody still has it open, which RegUnLoadKey refuses.</summary>
  public static void Unload(string sid) {
    bool was;
    RtlAdjustPrivilege(18, true, false, out was); // restore
    foreach (string key in new[] { sid + "_Classes", sid }) {
      string path = @"\Registry\User\" + key;
      NTNAME n = new NTNAME { len = (ushort)(path.Length * 2), max = (ushort)(path.Length * 2 + 2), text = Marshal.StringToHGlobalUni(path) };
      IntPtr at = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(NTNAME)));
      Marshal.StructureToPtr(n, at, false);
      OBJECT o = new OBJECT { size = Marshal.SizeOf(typeof(OBJECT)), name = at, flags = 0x40 }; // names in any case
      NtUnloadKey2(ref o, 1); // force
      Marshal.FreeHGlobal(at); Marshal.FreeHGlobal(n.text);
    }
  }
  public static bool HasProfile(string sid) { using (RegistryKey k = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\" + sid)) return k != null; }
  [DllImport("userenv", SetLastError = true)] static extern bool CreateEnvironmentBlock(out IntPtr e, IntPtr t, bool inherit);

  public static NamedPipeServerStream Pipe(string name, string sddl, int max, bool first) {
    SECATTR a = new SECATTR { size = Marshal.SizeOf(typeof(SECATTR)) };
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out a.sd, IntPtr.Zero)) throw new Win32Exception();
    SafePipeHandle h = CreateNamedPipeW(@"\\.\pipe\" + name, 3u | 0x40000000u | (first ? 0x80000u : 0u), 8, max, 1 << 20, 1 << 16, 0, ref a); // duplex, overlapped, this computer only
    int e = Marshal.GetLastWin32Error();
    Marshal.FreeHGlobal(a.sd);
    if (h.IsInvalid) throw new Win32Exception(e);
    return new NamedPipeServerStream(PipeDirection.InOut, true, false, h);
  }
  public static string ImagePath(IntPtr p) { StringBuilder b = new StringBuilder(1024); int n = b.Capacity; return QueryFullProcessImageNameW(p, 0, b, ref n) ? b.ToString() : ""; }
  public static SecurityIdentifier UserSid(IntPtr p) {
    IntPtr t;
    if (!OpenProcessToken(p, 8, out t)) throw new Win32Exception();
    try { using (WindowsIdentity i = new WindowsIdentity(t)) return i.User; } finally { CloseHandle(t); }
  }
  /// <summary>Whatever is put in here ends together with this process.</summary>
  public static IntPtr KillJob() {
    IntPtr j = CreateJobObjectW(IntPtr.Zero, null);
    JOBLIMIT l = new JOBLIMIT { flags = 0x2000 };
    SetInformationJobObject(j, 9, ref l, Marshal.SizeOf(typeof(JOBLIMIT)));
    return j;
  }
  static Process Start(IntPtr token, string cmd, IntPtr env, IntPtr job) {
    STARTUPINFO si = new STARTUPINFO { cb = Marshal.SizeOf(typeof(STARTUPINFO)), desktop = @"winsta0\default" }; PROCINFO pi;
    if (!CreateProcessAsUserW(token, null, new StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, false, 0x08000000u | (env == IntPtr.Zero ? 0u : 0x400u), env, Path.GetDirectoryName(Program.App), ref si, out pi)) throw new Win32Exception();
    if (job != IntPtr.Zero) AssignProcessToJobObject(job, pi.process);
    CloseHandle(pi.thread);
    try { return Process.GetProcessById(pi.pid); } finally { CloseHandle(pi.process); }
  }
  public static Process StartAsSystem(int session, string cmd, IntPtr job) {
    IntPtr mine, t;
    if (!OpenProcessToken(Process.GetCurrentProcess().Handle, 0xF01FF, out mine)) throw new Win32Exception();
    try {
      if (!DuplicateTokenEx(mine, 0xF01FF, IntPtr.Zero, 2, 1, out t)) throw new Win32Exception();
      try { if (!SetTokenInformation(t, 12, ref session, 4)) throw new Win32Exception(); return Start(t, cmd, IntPtr.Zero, job); } finally { CloseHandle(t); }
    } finally { CloseHandle(mine); }
  }
  public static void StartAsUser(int session, string cmd) {
    IntPtr t, env;
    if (!WTSQueryUserToken(session, out t)) throw new Win32Exception();
    try { if (!CreateEnvironmentBlock(out env, t, false)) env = IntPtr.Zero; Start(t, cmd, env, IntPtr.Zero).Dispose(); } finally { CloseHandle(t); }
  }
  public static List<Mon> Monitors() {
    List<Mon> l = new List<Mon>();
    MonProc f = (IntPtr m, IntPtr dc, ref RECT r, IntPtr d) => { MONITORINFO i = new MONITORINFO { size = Marshal.SizeOf(typeof(MONITORINFO)) }; if (GetMonitorInfo(m, ref i)) l.Add(new Mon { Name = i.name, R = i.r, Primary = (i.flags & 1) != 0 }); return true; };
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, f, IntPtr.Zero);
    GC.KeepAlive(f);
    return l;
  }
  public static void DrawCursor(IntPtr dc, int ox, int oy) {
    CURSORINFO c = new CURSORINFO { size = Marshal.SizeOf(typeof(CURSORINFO)) }; ICONINFO i;
    if (!GetCursorInfo(ref c) || c.flags != 1 || !GetIconInfo(c.cursor, out i)) return;
    DrawIconEx(dc, c.x - ox - i.x, c.y - oy - i.y, c.cursor, 0, 0, 0, IntPtr.Zero, 3);
    if (i.mask != IntPtr.Zero) DeleteObject(i.mask); if (i.color != IntPtr.Zero) DeleteObject(i.color);
  }
}
