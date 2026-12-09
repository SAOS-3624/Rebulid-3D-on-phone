"""位姿精度要求：给真值位姿注入已知误差，看深度怎么崩。
直接回答"迁移到现实需要多准的里程计"。"""
import numpy as np, cv2
import mc_end2end as M
import parallax_depth as P
import real_test as R

tex, world = M.load_textures(), M.build_scene()
base = np.array([14.0, M.CAM_Y, 24.0])
f = 257.05
P.W, P.H, P.FX, P.FY, P.CX, P.CY = R.W, R.H, f, f, R.W / 2, R.H / 2

rgbA, depA, _, lumA = M.render(world, tex, base)
rgbB, _, _, lumB = M.render(world, tex, base + np.array([1.0, 0, 0]))
la, lb = R.norm_lum(cv2.cvtColor(rgbA.astype(np.uint8), cv2.COLOR_RGB2GRAY)), \
         R.norm_lum(cv2.cvtColor(rgbB.astype(np.uint8), cv2.COLOR_RGB2GRAY))

def eval_with(dyaw_deg=0.0, dpitch_deg=0.0, dt=np.zeros(3), scale=1.0):
    """在真值 vC 上叠加误差，然后跑同一套匹配。"""
    Ry = cv2.Rodrigues(np.array([0, np.radians(dyaw_deg), 0]))[0]
    Rx = cv2.Rodrigues(np.array([np.radians(dpitch_deg), 0, 0]))[0]
    Rerr = (Ry @ Rx).T                       # 相机 B 相对 A 的额外旋转误差
    tv = (np.array([1.0, 0.0, 0.0]) + dt) * scale
    # X_B = Rerr^T (X_A - tv)  ->  我的接口 Rcam^T (X_A - tvec)，取 Rcam=Rerr, tvec=tv
    pa, Za, _, cA, _, oa = P.parallax_depth(la, lb, tv, stride=8, patch=7,
                                            z_lo=1.5, z_hi=60, Rcam=Rerr)
    cc, rr = pa[:, 0].astype(int), pa[:, 1].astype(int)
    gt = depA[rr, cc]
    m = oa & np.isfinite(Za) & (cA > 1.05) & (gt > 1.5) & (gt < 40)
    if m.sum() < 30:
        return None
    e = np.abs(Za - gt)[m]
    return dict(n=int(m.sum()), med=float(np.median(e)), ok1=float((e < 1).mean()))

print("=== 旋转误差（绕 Y 即偏航）===")
print(f"{'Δyaw°':>7}{'点数':>7}{'中位误差':>10}{'<1格':>8}   1°≈{f*np.pi/180:.1f}px 位移")
for b in (0.0, 0.05, 0.1, 0.2, 0.5, 1.0, 2.0, 5.0):
    r = eval_with(dyaw_deg=b)
    if r: print(f"{b:>7.2f}{r['n']:>7}{r['med']:>10.3f}{100*r['ok1']:>7.1f}%")
    else: print(f"{b:>7.2f}     -- 全部被拒")

print("\n=== 俯仰误差 ===")
for b in (0.0, 0.1, 0.5, 1.0, 2.0):
    r = eval_with(dpitch_deg=b)
    if r: print(f"{b:>7.2f}{r['n']:>7}{r['med']:>10.3f}{100*r['ok1']:>7.1f}%")
    else: print(f"{b:>7.2f}     -- 全部被拒")

print("\n=== 平移尺度误差（里程计打滑/尺度漂移）===")
for s in (0.8, 0.9, 0.95, 1.0, 1.05, 1.1, 1.2):
    r = eval_with(scale=s)
    if r: print(f"×{s:>5.2f}{r['n']:>7}{r['med']:>10.3f}{100*r['ok1']:>7.1f}%")
    else: print(f"×{s:>5.2f}     -- 全部被拒")
