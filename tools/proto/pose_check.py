"""单位测试：把 cv2 估位姿这条路接到合成场景上，和真值比。
如果这一步错了，真实素材的所有结果都不可信。"""
import numpy as np, cv2
import mc_end2end as M
import parallax_depth as P
import real_test as R

tex, world = M.load_textures(), M.build_scene()
base = np.array([14.0, M.CAM_Y, 24.0])
f = (R.W / 2) / np.tan(np.radians(70.0 / 2))
K = np.array([[f, 0, R.W / 2], [0, f, R.H / 2], [0, 0, 1]], np.float64)

for name, cb, gt_t, Rgt in [
    ("纯侧移 1 格", base + np.array([1.0, 0, 0]), np.array([1.0, 0, 0]), np.eye(3)),
    ("侧移+左转 8°", base + np.array([1.0, 0, 0]), np.array([1.0, 0, 0]),
     cv2.Rodrigues(np.array([0, np.radians(8), 0]))[0]),
]:
    rgbA, depA, _, lumA = M.render(world, tex, base)
    yaw = 0.0 if Rgt is np.eye(3) else -8.0
    rgbB, _, _, lumB = M.render(world, tex, cb, yaw=yaw)
    g1 = cv2.cvtColor(rgbA.astype(np.uint8), cv2.COLOR_RGB2GRAY)
    g2 = cv2.cvtColor(rgbB.astype(np.uint8), cv2.COLOR_RGB2GRAY)

    pose = R.estimate_pose(g1, g2, K)
    if pose is None:
        print(f"[{name}] 估位姿失败"); continue
    Rcv, tcv = pose["R"], pose["t"]
    # 真值：相机 B 在 A 系里位移 gt_t，B 相对 A 的旋转是 Ry(yaw)
    Rgt_true = cv2.Rodrigues(np.array([0, np.radians(yaw), 0]))[0]
    ang = np.degrees(np.arccos(np.clip((np.trace(Rcv @ Rgt_true.T) - 1) / 2, -1, 1)))
    print(f"\n[{name}] 特征内点 {pose['n_in']}  旋转估计误差 {ang:.2f}°")
    print(f"  估出 t（方向）{tcv.round(3)}  |t|={np.linalg.norm(tcv):.3f}")

    Rcam, tvec = Rcv.T, -(Rcv.T @ tcv)
    la, lb = R.norm_lum(g1), R.norm_lum(g2)
    P.W, P.H, P.FX, P.FY, P.CX, P.CY = R.W, R.H, f, f, R.W / 2, R.H / 2
    pa, Za, _, cA, _, oa = P.parallax_depth(la, lb, tvec, stride=8, patch=7,
                                            z_lo=1.5, z_hi=60, Rcam=Rcam)
    cc, rr = pa[:, 0].astype(int), pa[:, 1].astype(int)
    gt = depA[rr, cc]
    m = oa & np.isfinite(Za) & (cA > 1.05) & (gt > 1.5) & (gt < 40)
    if m.sum() < 20:
        print("  没有点通过"); continue
    ratio = Za[m] / gt[m]                      # 尺度未知 -> 看分布的集中度
    med = float(np.median(ratio))
    rel = np.abs(Za[m] / med - gt[m]) / gt[m]
    print(f"  点 {m.sum()}  Za/gt 中位 {med:.3f}（应≈1/|t|，尺度未知所以看离散度）"
          f"  相对误差 中位 {np.median(rel)*100:.1f}%  <20%占比 {100*(rel<0.2).mean():.0f}%")
