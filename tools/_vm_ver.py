import ctypes,time
from ctypes import c_float,byref,create_string_buffer,c_void_p,POINTER
dll=ctypes.CDLL(r"C:/Program Files (x86)/VB/Voicemeeter/voicemeeterRemote64.dll")
print("login",dll.VBVMR_Login()); time.sleep(0.5)
for _ in range(4): dll.VBVMR_IsParametersDirty(); time.sleep(0.08)
def f(n):
    v=c_float(); r=dll.VBVMR_GetParameterFloat(n.encode(),byref(v)); return r,v.value
def s(n):
    b=create_string_buffer(256); r=dll.VBVMR_GetParameterStringA(n.encode(),b); return r,b.value.decode('utf8','ignore')
print("version",s("voicemeeter.version"),"type",f("voicemeeter.type"))
print("--- strips (0..7) ---")
for i in range(8):
    r=f(f"Strip[{i}].A1")[0]
    if r!=0: continue
    label=s(f"Strip[{i}].label")[1]
    vals={p:f(f"Strip[{i}].{p}")[1] for p in ["A1","A2","A3","B1","B2","B3","gain","mute"]}
    print(f"  Strip[{i}] label={label!r} "+" ".join(f"{k}={v:.0f}" for k,v in vals.items()))
print("--- buses (0..7) ---")
for b in range(8):
    r,n=s(f"Bus[{b}].device.name")
    if r==0 and n: print(f"  Bus[{b}] = {n!r}")
print("logout",dll.VBVMR_Logout())
