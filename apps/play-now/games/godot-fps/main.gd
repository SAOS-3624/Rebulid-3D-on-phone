## games/godot-fps/main.gd — 真 3D 的第一人称（Godot 4.7），给 PlayNow 当第三款游戏。
##
## ## 它和外面怎么对接（**只交画面，不交状态**）
##
## ```
## 游戏 → frame.png   每个渲染帧写一张 PNG（这就是"交画面"）
## 游戏 ← cmd.json    读方向/前进/交互（这是"输入"，不是状态）
## ```
##
## 关键：**只有这两个文件**。没有 socket、没有 RPC、没有"读一下我在哪"。
## 适配器能拿到的只有 `frame.png` 的像素；判据也只能数像素。
##
## ## 画面里的两件事实
##
## | 事实 | 画面表现 |
## |---|---|
## | 按下了开关 | 正面那个方块从**红**变**绿** |
## | 出口通电了 | 远处的出口地台从灰变**青** |

extends Node3D

# ── 对接文件（和 adapter.mjs 约定的两个路径）
const CMD_PATH := "res://cmd.json"
const SHOT_PATH := "res://frame.png"

# 世界坐标
const SWITCH_POS := Vector3(0.0, 1.2, -6.0)
const EXIT_POS := Vector3(6.0, 1.2, -11.6)   # 北墙上的出口面板（竖着才看得见）
const EYE := 1.6

var cam: Camera3D
var switch_mat: StandardMaterial3D
var exit_mat: StandardMaterial3D

var yaw := 0.0                      # 弧度，0 = 朝 -Z
var pos := Vector3(0.0, EYE, 2.0)
var pressed := false
var cmd := {"turn": 0.0, "fwd": 0.0, "interact": false}

var _shot_t := 0.0
var _shot_busy := false
var _interact_latch := false

func _ready() -> void:
	_build_world()
	_write_ready()

## ── 场景：地板 + 四堵墙 + 一个开关方块 + 一个出口地台
func _build_world() -> void:
	var env := WorldEnvironment.new()
	var e := Environment.new()
	e.background_mode = Environment.BG_COLOR
	e.background_color = Color(0.10, 0.12, 0.18)
	e.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	e.ambient_light_color = Color(0.55, 0.58, 0.68)
	e.ambient_light_energy = 1.0
	env.environment = e
	add_child(env)

	var sun := DirectionalLight3D.new()
	sun.rotation_degrees = Vector3(-50, -30, 0)
	sun.light_energy = 1.2
	add_child(sun)

	_add_box("Floor", Vector3(24, 0.2, 24), Vector3(0, -0.1, 0), Color(0.42, 0.39, 0.34))
	_add_box("WallN", Vector3(24, 4, 0.4), Vector3(0, 2, -12), Color(0.52, 0.52, 0.58))
	_add_box("WallS", Vector3(24, 4, 0.4), Vector3(0, 2, 12), Color(0.52, 0.52, 0.58))
	_add_box("WallE", Vector3(0.4, 4, 24), Vector3(12, 2, 0), Color(0.46, 0.46, 0.52))
	_add_box("WallW", Vector3(0.4, 4, 24), Vector3(-12, 2, 0), Color(0.46, 0.46, 0.52))

	# 中间一根柱子，给画面一点深度参照
	_add_box("Pillar", Vector3(0.8, 4, 0.8), Vector3(-3.0, 2, -3.0), Color(0.60, 0.56, 0.50))

	# 开关方块：红 → 绿
	switch_mat = StandardMaterial3D.new()
	switch_mat.albedo_color = Color(0.86, 0.16, 0.16)
	var sw := _add_box("Switch", Vector3(0.9, 0.9, 0.9), SWITCH_POS, Color.WHITE)
	(sw.mesh as BoxMesh).material = switch_mat

	# 出口地台：灰 → 青
	exit_mat = StandardMaterial3D.new()
	exit_mat.albedo_color = Color(0.30, 0.30, 0.34)
	# 出口面板：灰 → 青
	# 🔴 必须**竖着**。一开始做成平躺的地台，1.6 m 眼高看 6 m 外的平板 =
	#    几乎零像素（实测青像素 0），判据永远不可能通过。
	var ex := _add_box("Exit", Vector3(1.8, 2.6, 0.25), EXIT_POS, Color.WHITE)
	(ex.mesh as BoxMesh).material = exit_mat

	cam = Camera3D.new()
	cam.fov = 75.0
	cam.near = 0.05
	add_child(cam)
	_apply_camera()

func _add_box(n: String, size: Vector3, at: Vector3, col: Color) -> MeshInstance3D:
	var mi := MeshInstance3D.new()
	mi.name = n
	var bm := BoxMesh.new()
	bm.size = size
	mi.mesh = bm
	if col != Color.WHITE:
		var m := StandardMaterial3D.new()
		m.albedo_color = col
		bm.material = m
	mi.position = at
	add_child(mi)
	return mi

## ── 每帧：读命令 → 动 → 写截图
func _process(delta: float) -> void:
	_read_cmd()
	_tick(delta)
	_shot_t += delta
	if _shot_t >= 0.08 and not _shot_busy:      # 约 12 fps 写一张，够用又不占满磁盘
		_shot_t = 0.0
		_save_shot()

func _tick(delta: float) -> void:
	# 🔴 Godot 里绕 +Y 旋转是**逆时针**（从上看），所以 `turn: +1`（右转）要**减** yaw。
	#    第一版写成加，结果"右转"实际在往左转，出口永远看不见（青像素一直 0）。
	yaw -= float(cmd.get("turn", 0.0)) * deg_to_rad(90.0) * delta

	var fwd := float(cmd.get("fwd", 0.0))
	if fwd != 0.0:
		var dir := Vector3(-sin(yaw), 0.0, -cos(yaw)) * fwd * 2.6 * delta
		pos += dir
		pos.x = clampf(pos.x, -11.4, 11.4)
		pos.z = clampf(pos.z, -11.4, 11.4)

	# 交互：站得够近就按下（一次性，按住不会重复触发）
	var want := bool(cmd.get("interact", false))
	if want and not _interact_latch:
		_interact_latch = true
		var d := Vector2(pos.x - SWITCH_POS.x, pos.z - SWITCH_POS.z).length()
		if d < 2.6:
			pressed = true
			switch_mat.albedo_color = Color(0.20, 0.86, 0.30)      # 绿
			exit_mat.albedo_color = Color(0.20, 0.80, 0.95)        # 青
	elif not want:
		_interact_latch = false

	_apply_camera()

func _apply_camera() -> void:
	if cam:
		cam.position = pos
		cam.rotation = Vector3(0.0, yaw, 0.0)

func _read_cmd() -> void:
	var f := FileAccess.open(CMD_PATH, FileAccess.READ)
	if f == null:
		return
	var txt := f.get_as_text()
	f.close()
	var j: Variant = JSON.parse_string(txt)
	if j is Dictionary:
		cmd = j

func _save_shot() -> void:
	_shot_busy = true
	await RenderingServer.frame_post_draw
	var img := get_viewport().get_texture().get_image()
	img.save_png(SHOT_PATH)
	_shot_busy = false

func _write_ready() -> void:
	var f := FileAccess.open("res://ready.txt", FileAccess.WRITE)
	if f:
		f.store_string("ready")
		f.close()
