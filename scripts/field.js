/* The field: a strange attractor made of particles. Each particle is pushed only by the
   attractor's own equations, so however far a click scatters them, they return to the same shape.

   Plain WebGL2, no library. Per frame, all on the GPU:
     1. step    transform feedback integrates position and disturbance
     2. light   particles are drawn from the lamp into four depth slices, so they shade each other
     3. scene   particles are drawn as small lenses into an HDR buffer that decays, leaving trails
     4. bloom   two blurred copies, then tone mapping onto the page

   Exposes window.field = { names, count, first, set(name), kick() }, or nothing without WebGL2. */
(function () {
    'use strict';

    var hero = document.querySelector('.hero');
    var canvas = document.querySelector('.field');
    var gl = canvas.getContext('webgl2', { alpha: true, antialias: false, depth: false, powerPreference: 'high-performance' });
    if (!gl) { return; }

    var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var phone = window.matchMedia('(max-width: 860px)');
    var PORTRAIT = 'assets/david_grimm_26.webp';
    var COUNT = phone.matches ? 49152 : 262144;
    var LAMP = 256;          /* side of the light's density map */
    var DISTANCE = 3.6;      /* camera to centre; the shapes have a radius of about 1 */

    /* centre and scale bring each system to that radius; rate is its time per second.
       A system with a sway rocks around its yaw instead of turning: Lorenz is flat from the side. */
    var SYSTEMS = {
        lorenz:    { id: 0, centre: [0, 0, 25],         scale: 1 / 25,  rate: 0.20, tilt: 0.10, yaw: -0.9, sway: 0.7 },
        thomas:    { id: 1, centre: [0, 0, 0],          scale: 1 / 4.4, rate: 2.60, tilt: 0.50, yaw: 0.6 },
        aizawa:    { id: 2, centre: [0, 0, 0.6],        scale: 1 / 1.8, rate: 0.75, tilt: 0.35, yaw: 0.0 },
        halvorsen: { id: 3, centre: [-3.2, -3.2, -3.2], scale: 1 / 12,  rate: 0.32, tilt: 0.60, yaw: 0.8 }
    };

    /* ---- Shaders ---- */

    var HEAD = '#version 300 es\nprecision highp float;\nprecision highp int;\n';

    var NOISE = [
        'vec3 hash(uint n) {',
        '  uvec3 v = uvec3(n, n * 1664525u + 1013904223u, n * 22695477u + 1u);',
        '  v = v * 1664525u + 1013904223u;',
        '  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;',
        '  v ^= v >> 16u;',
        '  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;',
        '  return vec3(v >> 8u) / 16777216.0;',
        '}'
    ].join('\n');

    var CAMERA = [
        'uniform mat3 view;',     /* world to camera, rotation only */
        'uniform vec4 stage;',    /* focal length x, y and centre x, y, in clip space */
        'const float DISTANCE = ' + DISTANCE.toFixed(2) + ';',
        'vec4 project(vec3 eye) {',
        '  float w = DISTANCE - eye.z;',
        '  return vec4(eye.xy * stage.xy + stage.zw * w, 0.0, w);',
        '}'
    ].join('\n');

    var STEP = HEAD + NOISE + CAMERA + [
        'layout(location = 0) in vec4 place;',    /* position, heat */
        'layout(location = 1) in vec4 push;',     /* disturbance velocity, respawn count */
        'layout(location = 2) in vec4 goal;',     /* portrait position, brightness */
        'uniform int system; uniform vec3 centre; uniform float scale; uniform float rate;',
        'uniform float dt; uniform float time; uniform float form;',
        'uniform vec4 pointer;',                  /* clip position, velocity in radii per second */
        'uniform vec2 radius;',                   /* one world unit at the centre, in clip space */
        'uniform vec4 shock;',                    /* origin, age */
        'out vec4 outPlace; out vec4 outPush;',

        'vec3 flow(vec3 p) {',
        '  if (system == 0) return vec3(10.0 * (p.y - p.x), p.x * (28.0 - p.z) - p.y, p.x * p.y - 2.6667 * p.z);',
        '  if (system == 1) return sin(p.yzx) - 0.19 * p;',
        '  if (system == 2) return vec3((p.z - 0.7) * p.x - 3.5 * p.y, 3.5 * p.x + (p.z - 0.7) * p.y,',
        '    0.6 + 0.95 * p.z - p.z * p.z * p.z / 3.0 - dot(p.xy, p.xy) * (1.0 + 0.25 * p.z) + 0.1 * p.z * p.x * p.x * p.x);',
        '  return -1.4 * p - 4.0 * p.yzx - 4.0 * p.zxy - p.yzx * p.yzx;',
        '}',
        /* The systems use z as up; the page uses y. */
        'vec3 field(vec3 p) { vec3 v = flow(vec3(p.x, -p.z, p.y) / scale + centre) * scale * rate; return vec3(v.x, v.z, -v.y); }',

        'void main() {',
        '  uint id = uint(gl_VertexID);',
        '  vec3 seed = hash(id);',
        '  vec3 p = place.xyz, d = push.xyz;',
        '  float h = dt * (0.75 + 0.5 * seed.x);',   /* slightly different clocks keep particles from marching in step */

        /* Released from the portrait grain by grain, sweeping across the face. */
        '  float order = 0.62 * clamp(goal.x * 0.5 + 0.5, 0.0, 1.0) + 0.38 * seed.y;',
        '  float hold = smoothstep(0.0, 0.3, form * 1.3 - order);',

        '  vec3 v = field(p);',
        '  v = field(p + v * h * 0.5);',
        '  float speed = length(v);',
        '  v *= min(1.0, 7.0 / max(speed, 1e-4));',

        '  vec3 eye = view * p;',
        '  vec4 clip = project(eye);',
        '  vec2 off = (clip.xy / clip.w - pointer.xy) / radius;',
        '  float near = exp(-dot(off, off) * 14.0);',
        '  vec3 stir = vec3(pointer.zw + vec2(-off.y, off.x) * length(pointer.zw) * 2.5, (seed.z - 0.5) * length(pointer.zw));',
        '  d += transpose(view) * stir * near * dt * 7.0;',

        '  if (shock.w >= 0.0) {',
        '    vec3 away = p - shock.xyz;',
        '    float r = length(away) + 1e-4;',
        '    float front = (r - shock.w * 3.4) * 5.0;',
        '    d += (away / r + (seed - 0.5) * 0.9) * exp(-front * front) * exp(-shock.w * 1.8) * dt * 19.0;',
        '  }',

        '  d *= exp(-dt * mix(1.5, 4.0, hold));',
        '  p += v * h * (1.0 - hold) + d * dt;',

        '  vec3 rest = goal.xyz + 0.004 * sin(time * (1.0 + seed * 2.0) + seed.zxy * 40.0);',
        '  p = mix(p, rest, hold * (1.0 - exp(-dt * (2.2 + 3.5 * seed.z))));',

        /* Some systems let go of what is thrown too far. Bring those back near the middle. */
        '  float lives = push.w;',
        '  if (!(dot(p, p) < 14.0)) {',
        '    lives = mod(lives + 1.0, 64.0);',
        '    p = (hash(id + uint(lives + 1.0) * 7919u) - 0.5) * 0.7; d = vec3(0.0);',
        '  }',
        '  outPlace = vec4(p, mix(place.w, min(length(d) * 0.55, 1.6), 1.0 - exp(-dt * 9.0)));',
        '  outPush = vec4(d, lives);',
        '  gl_Position = vec4(0.0);',
        '}'
    ].join('\n');

    var NOTHING = HEAD + 'out vec4 c; void main() { c = vec4(0.0); }';

    /* Each slice counts the particles in front of it, so one lookup says how much light is left. */
    var LAMP_SPACE = [
        'uniform mat3 lamp;',
        'vec3 lit(vec3 p) { vec3 q = lamp * p / 1.7; return vec3(q.xy, clamp(0.5 - q.z * 0.5, 0.0, 1.0)); }'
    ].join('\n');

    var LIGHT_V = HEAD + LAMP_SPACE + [
        'layout(location = 0) in vec4 place;',
        'uniform float grain; out vec4 slices;',
        'void main() {',
        '  vec3 q = lit(place.xyz);',
        '  slices = step(vec4(q.z), vec4(0.25, 0.5, 0.75, 1.0)) * grain;',
        '  gl_Position = vec4(q.xy, 0.0, 1.0); gl_PointSize = 3.0;',
        '}'
    ].join('\n');
    var LIGHT_F = HEAD + 'in vec4 slices; out vec4 c; void main() { c = slices; }';

    var SCENE_V = HEAD + NOISE + CAMERA + LAMP_SPACE + [
        'layout(location = 0) in vec4 place;',
        'layout(location = 2) in vec4 goal;',
        'uniform sampler2D shade; uniform float form; uniform float energy; uniform float pixel; uniform float blur;',
        'out vec3 tint;',
        'void main() {',
        '  vec3 seed = hash(uint(gl_VertexID));',
        '  vec4 clip = project(view * place.xyz);',
        '  if (clip.w < 0.5) { gl_Position = vec4(9.0, 9.0, 9.0, 1.0); gl_PointSize = 1.0; tint = vec3(0.0); return; }',

        '  vec3 q = lit(place.xyz);',
        '  vec4 s = texture(shade, q.xy * 0.5 + 0.5);',
        '  float at = q.z * 4.0;',
        '  float depth = at < 1.0 ? s.x * at : at < 2.0 ? mix(s.x, s.y, at - 1.0) : at < 3.0 ? mix(s.y, s.z, at - 2.0) : mix(s.z, s.w, at - 3.0);',
        '  float light = exp(-depth);',

        /* Orange where the lamp reaches, teal in the shade. */
        '  vec3 cold = vec3(0.0, 0.30, 0.27);',
        '  vec3 warm = vec3(1.0, 0.40, 0.075);',
        '  vec3 color = mix(cold, warm * 1.3, smoothstep(0.12, 0.75, light)) + vec3(1.0, 0.75, 0.5) * pow(light, 5.0) * 0.8;',

        '  float order = 0.62 * clamp(goal.x * 0.5 + 0.5, 0.0, 1.0) + 0.38 * seed.y;',
        '  float hold = smoothstep(0.0, 0.3, form * 1.3 - order);',
        '  vec3 face = mix(cold * 0.9, warm, smoothstep(0.15, 0.6, goal.w)) * (0.1 + 0.55 * goal.w) + vec3(1.0, 0.8, 0.6) * pow(goal.w, 4.0) * 0.3;',
        '  color = mix(color, face, hold);',

        '  color += vec3(1.0, 0.62, 0.3) * place.w * 0.7;',
        '  color *= mix(0.45 + 1.1 * seed.z * seed.z + step(0.997, seed.x) * 7.0, 0.8, hold * 0.8);',

        /* Out of focus means larger and fainter, never brighter. */
        '  float coc = abs(clip.w - DISTANCE + 0.25) * blur * mix(1.0, 0.25, hold);',
        '  float size = clamp((1.0 + coc * coc) * pixel, 1.0, 16.0 * pixel);',
        '  tint = color * energy / (size * size) * (DISTANCE * DISTANCE) / (clip.w * clip.w);',
        '  gl_Position = clip; gl_PointSize = size;',
        '}'
    ].join('\n');
    var SCENE_F = HEAD + [
        'in vec3 tint; out vec4 c;',
        'void main() {',
        '  float r = length(gl_PointCoord - 0.5) * 2.0;',
        '  c = vec4(tint * smoothstep(1.05, 0.7, r) * 1.3, 1.0);',
        '}'
    ].join('\n');

    var QUAD_V = HEAD + 'out vec2 uv; void main() { uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0); }';
    var BLUR_F = HEAD + [
        'in vec2 uv; out vec4 c; uniform sampler2D image; uniform vec2 stride;',
        'void main() {',
        '  c = texture(image, uv) * 0.227;',
        '  c += (texture(image, uv + stride * 1.385) + texture(image, uv - stride * 1.385)) * 0.316;',
        '  c += (texture(image, uv + stride * 3.231) + texture(image, uv - stride * 3.231)) * 0.0703;',
        '}'
    ].join('\n');
    var FINISH_F = HEAD + [
        'in vec2 uv; out vec4 c; uniform sampler2D image; uniform sampler2D close; uniform sampler2D wide;',
        'void main() {',
        '  vec3 x = texture(image, uv).rgb + texture(close, uv).rgb * 0.22 + texture(wide, uv).rgb * 0.2;',
        '  x = 1.0 - exp(-x * 1.25);',
        '  float grain = fract(52.98 * fract(dot(gl_FragCoord.xy, vec2(0.0671, 0.00584)))) - 0.5;',
        '  x = clamp(x + grain / 255.0, 0.0, 1.0);',
        '  c = vec4(x, max(x.r, max(x.g, x.b)));',
        '}'
    ].join('\n');

    /* ---- GPU objects ---- */

    var step, light, scene, blurPass, finish;
    var buffers, goals, stepArrays, drawArrays, feedback, blank;
    var shadeMap, full, near, far, hdr, turn, live;

    function program(vertex, fragment, varyings) {
        var p = gl.createProgram();
        [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]].forEach(function (part) {
            var s = gl.createShader(part[0]);
            gl.shaderSource(s, part[1]);
            gl.compileShader(s);
            gl.attachShader(p, s);
            if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) { console.error(gl.getShaderInfoLog(s)); }
        });
        if (varyings) { gl.transformFeedbackVaryings(p, varyings, gl.INTERLEAVED_ATTRIBS); }
        gl.linkProgram(p);
        var u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) || 0;
        for (var i = 0; i < n; i++) {
            var name = gl.getActiveUniform(p, i).name;
            u[name] = gl.getUniformLocation(p, name);
        }
        return { p: p, u: u };
    }

    function surface(w, h) {
        var texture = gl.createTexture(), frame = gl.createFramebuffer();
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texStorage2D(gl.TEXTURE_2D, 1, hdr ? gl.RGBA16F : gl.RGBA8, w, h);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        return { texture: texture, frame: frame, w: w, h: h };
    }

    function drop(s) {
        if (s) { gl.deleteTexture(s.texture); gl.deleteFramebuffer(s.frame); }
    }

    function build() {
        hdr = !!(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
        step = program(STEP, NOTHING, ['outPlace', 'outPush']);
        light = program(LIGHT_V, LIGHT_F);
        scene = program(SCENE_V, SCENE_F);
        blurPass = program(QUAD_V, BLUR_F);
        finish = program(QUAD_V, FINISH_F);

        /* Everything starts as a loose cloud of noise. */
        var data = new Float32Array(COUNT * 8);
        for (var i = 0; i < COUNT; i++) {
            var z = Math.random() * 2 - 1, a = Math.random() * 6.2832, r = 0.3 + 1.5 * Math.cbrt(Math.random()), s = Math.sqrt(1 - z * z);
            data[i * 8] = r * s * Math.cos(a);
            data[i * 8 + 1] = r * z * 0.8;
            data[i * 8 + 2] = r * s * Math.sin(a);
        }
        goals = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, goals);
        gl.bufferData(gl.ARRAY_BUFFER, goalData || COUNT * 16, gl.STATIC_DRAW);
        buffers = []; stepArrays = []; drawArrays = [];
        for (i = 0; i < 2; i++) {
            buffers[i] = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buffers[i]);
            gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_COPY);
            [stepArrays, drawArrays].forEach(function (arrays, drawing) {
                arrays[i] = gl.createVertexArray();
                gl.bindVertexArray(arrays[i]);
                gl.bindBuffer(gl.ARRAY_BUFFER, buffers[i]);
                gl.enableVertexAttribArray(0);
                gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0);
                if (!drawing) {
                    gl.enableVertexAttribArray(1);
                    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 16);
                }
                gl.bindBuffer(gl.ARRAY_BUFFER, goals);
                gl.enableVertexAttribArray(2);
                gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 0, 0);
            });
        }
        blank = gl.createVertexArray();
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        feedback = gl.createTransformFeedback();
        shadeMap = surface(LAMP, LAMP);
        full = near = far = null;
        turn = 0;
        live = COUNT;
        gl.disable(gl.DEPTH_TEST);
    }

    /* ---- The portrait: brighter parts of the photo attract more particles ---- */

    var goalData = null;

    function readPortrait(image) {
        var side = 260, c = document.createElement('canvas'), pixels;
        c.width = c.height = side;
        var draw = c.getContext('2d', { willReadFrequently: true });
        draw.drawImage(image, 0, 0, side, side);
        try { pixels = draw.getImageData(0, 0, side, side).data; } catch (e) { return; }   /* opened from disk */
        var lum = new Float32Array(side * side), sums = new Float32Array(side * side), total = 0, x, y, i;
        for (i = 0; i < lum.length; i++) {
            lum[i] = (pixels[i * 4] * 0.3 + pixels[i * 4 + 1] * 0.59 + pixels[i * 4 + 2] * 0.11) / 255;
        }
        for (i = 0; i < lum.length; i++) {
            x = i % side; y = (i / side) | 0;
            var edge = x && y ? Math.abs(lum[i] - lum[i - 1]) + Math.abs(lum[i] - lum[i - side]) : 0;
            var fade = Math.min(1, (side - y) / 40);
            /* The backdrop sits just under 0.2. Edges bring out the hair, beard and shoulders. */
            total += (Math.pow(Math.max(0, lum[i] - 0.2), 1.15) + Math.min(edge, 0.25) * 0.55 + 0.004) * fade;
            sums[i] = total;
        }
        goalData = new Float32Array(COUNT * 4);
        for (i = 0; i < COUNT; i++) {
            var want = Math.random() * total, lo = 0, hi = sums.length - 1;
            while (lo < hi) { var mid = (lo + hi) >> 1; if (sums[mid] < want) { lo = mid + 1; } else { hi = mid; } }
            x = (lo % side + Math.random()) / side * 2 - 1;
            y = 1 - ((lo / side | 0) + Math.random()) / side * 2;
            /* A rough head shape for depth, so the face turns like a relief. */
            var dx = x / 0.62, dy = (y - 0.02) / 0.9;
            var bulge = Math.sqrt(Math.max(0, 1 - dx * dx - dy * dy));
            goalData.set([x * 1.08, y * 1.08, bulge * 0.5 - 0.2 + lum[lo] * 0.1, Math.min(1, lum[lo] * 1.35)], i * 4);
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, goals);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, goalData);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
    }

    /* ---- State ---- */

    /* Phones have no shape buttons, and Thomas reads best at that size. */
    var first = phone.matches ? 'thomas' : 'lorenz';
    var system = SYSTEMS[first], portrait = false, form = 0, releaseAt = Infinity;
    var spin = system.yaw, tilt = system.tilt, lean = [0, 0], facing = 0;
    var clock = 0, width = 0, height = 0, pixel = 1, radius = 1, stage = [1, 1, 0, 0];
    var pointer = { x: 9, y: 9, vx: 0, vy: 0, aimX: 0, aimY: 0, seen: 0 };
    var shock = [0, 0, 0, -1];
    var view = new Float32Array(9), lamp = new Float32Array(9);

    /* Column-major product of two 3x3 matrices. */
    function times(a, b, into) {
        for (var col = 0; col < 3; col++) {
            for (var row = 0; row < 3; row++) {
                into[col * 3 + row] = a[row] * b[col * 3] + a[3 + row] * b[col * 3 + 1] + a[6 + row] * b[col * 3 + 2];
            }
        }
    }
    function turnY(a) { var c = Math.cos(a), s = Math.sin(a); return [c, 0, -s, 0, 1, 0, s, 0, c]; }
    function turnX(a) { var c = Math.cos(a), s = Math.sin(a); return [1, 0, 0, 0, c, s, 0, -s, c]; }

    var LAMP_TURN = new Float32Array(9);
    times(turnX(0.75), turnY(-0.85), LAMP_TURN);   /* over the viewer's right shoulder */

    function look(dt) {
        var ease = 1 - Math.exp(-dt * 2.5);
        lean[0] += (pointer.aimX - lean[0]) * ease;
        lean[1] += (pointer.aimY - lean[1]) * ease;
        facing += ((portrait ? 1 : 0) - facing) * (1 - Math.exp(-dt * (portrait ? 5 : 1.4)));
        if (system.sway) {
            var goal = system.yaw + system.sway * Math.sin(clock * 0.22) - spin;
            spin += Math.atan2(Math.sin(goal), Math.cos(goal)) * (1 - Math.exp(-dt * 1.5));
        } else { spin += dt * 0.16 * (1 - facing); }
        tilt += (system.tilt - tilt) * ease;
        /* The portrait faces the viewer and only sways; an attractor keeps turning. */
        var away = Math.atan2(Math.sin(spin), Math.cos(spin));
        var yaw = away * (1 - facing) + facing * (0.22 * Math.sin(clock * 0.6) - 0.12);
        times(turnX(tilt * (1 - facing) + lean[1] * 0.18), turnY(yaw + lean[0] * 0.3), view);
        times(LAMP_TURN, view, lamp);
    }

    function advance(dt) {
        gl.useProgram(step.p);
        var u = step.u;
        gl.uniformMatrix3fv(u.view, false, view);
        gl.uniform4fv(u.stage, stage);
        gl.uniform1i(u.system, system.id);
        gl.uniform3fv(u.centre, system.centre);
        gl.uniform1f(u.scale, system.scale);
        gl.uniform1f(u.rate, system.rate);
        gl.uniform1f(u.dt, dt);
        gl.uniform1f(u.time, clock);
        gl.uniform1f(u.form, form);
        gl.uniform4f(u.pointer, pointer.x, pointer.y, pointer.vx, pointer.vy);
        gl.uniform2f(u.radius, stage[0] / DISTANCE, stage[1] / DISTANCE);
        gl.uniform4fv(u.shock, shock);
        gl.bindVertexArray(stepArrays[turn]);
        gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, feedback);
        gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, buffers[1 - turn]);
        gl.enable(gl.RASTERIZER_DISCARD);
        gl.beginTransformFeedback(gl.POINTS);
        gl.drawArrays(gl.POINTS, 0, live);
        gl.endTransformFeedback();
        gl.disable(gl.RASTERIZER_DISCARD);
        gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
        gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
        turn = 1 - turn;
    }

    function into(target) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.frame : null);
        gl.viewport(0, 0, target ? target.w : canvas.width, target ? target.h : canvas.height);
    }
    function use(unit, target) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, target.texture);
    }
    function blur(from, pair) {
        gl.uniform1i(blurPass.u.image, 0);
        into(pair[0]); use(0, from);
        gl.uniform2f(blurPass.u.stride, 1 / pair[0].w, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        into(pair[1]); use(0, pair[0]);
        gl.uniform2f(blurPass.u.stride, 0, 1 / pair[0].h);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    function render(keep) {
        gl.bindVertexArray(drawArrays[turn]);
        gl.enable(gl.BLEND);

        gl.blendFunc(gl.ONE, gl.ONE);
        gl.useProgram(light.p);
        into(shadeMap);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.uniformMatrix3fv(light.u.lamp, false, lamp);
        gl.uniform1f(light.u.grain, 0.016 * 262144 / live);
        gl.drawArrays(gl.POINTS, 0, live);

        /* Fade the last frame rather than clearing it: fast particles draw threads. */
        into(full);
        gl.useProgram(finish.p);
        gl.blendColor(0, 0, 0, keep);
        gl.blendFunc(gl.ZERO, gl.CONSTANT_ALPHA);
        gl.bindVertexArray(blank);
        use(0, shadeMap); use(1, shadeMap); use(2, shadeMap);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        gl.blendFunc(gl.ONE, gl.ONE);
        gl.useProgram(scene.p);
        gl.bindVertexArray(drawArrays[turn]);
        use(0, shadeMap);
        gl.uniform1i(scene.u.shade, 0);
        gl.uniformMatrix3fv(scene.u.view, false, view);
        gl.uniformMatrix3fv(scene.u.lamp, false, lamp);
        gl.uniform4fv(scene.u.stage, stage);
        gl.uniform1f(scene.u.form, form);
        gl.uniform1f(scene.u.pixel, pixel);
        gl.uniform1f(scene.u.blur, 2.1 * Math.min(1, radius / 300));
        gl.uniform1f(scene.u.energy, 1.5 * radius * radius * pixel * pixel / live * (1 - keep));
        gl.drawArrays(gl.POINTS, 0, live);
        gl.disable(gl.BLEND);

        gl.bindVertexArray(blank);
        gl.useProgram(blurPass.p);
        blur(full, near);
        blur(near[1], far);

        into(null);
        gl.useProgram(finish.p);
        use(0, full); use(1, near[1]); use(2, far[1]);
        gl.uniform1i(finish.u.image, 0);
        gl.uniform1i(finish.u.close, 1);
        gl.uniform1i(finish.u.wide, 2);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindVertexArray(null);
    }

    /* ---- Fit: the shape stands right of the headline, or in its own band on phones ---- */

    var sharpness = 1;

    function fit() {
        width = canvas.clientWidth; height = canvas.clientHeight;
        if (!width || !height || gl.isContextLost()) { return; }
        pixel = Math.min(window.devicePixelRatio || 1, 1.5) * sharpness;
        var w = Math.max(1, Math.round(width * pixel)), h = Math.max(1, Math.round(height * pixel));
        var cx, cy;
        if (phone.matches) {
            var band = parseFloat(getComputedStyle(hero, '::after').height) || 220;
            radius = band * 0.46; cx = width / 2; cy = height - band / 2;
        } else {
            radius = Math.min(height * 0.38, width * 0.25); cx = width * 0.77; cy = height * 0.48;
        }
        stage = [radius * DISTANCE / (width / 2), radius * DISTANCE / (height / 2), cx / width * 2 - 1, 1 - cy / height * 2];
        if (!full || full.w !== w || full.h !== h) {
            canvas.width = w; canvas.height = h;
            [full].concat(near || [], far || []).forEach(drop);
            var q = function (n) { return surface(Math.max(1, w / n | 0), Math.max(1, h / n | 0)); };
            full = q(1); near = [q(4), q(4)]; far = [q(16), q(16)];
        }
        if (reduce) { settle(); } else { render(0); }
    }

    /* Reduced motion: work the shape out unseen, then show it once. */
    function settle() {
        form = portrait ? 1 : 0; facing = form; tilt = system.tilt;
        spin = system.yaw;
        look(0);
        for (var i = 0; i < 260; i++) { advance(1 / 40); }
        render(0);
    }

    /* ---- Loop ---- */

    var frame = 0, last = 0, onScreen = true, quietAt = 0, slow = 0, frames = 0;

    function tick(now) {
        frame = 0;
        if (!onScreen || gl.isContextLost()) { return; }
        frame = requestAnimationFrame(tick);
        /* Phones run at half rate and yield completely while the page is moving. */
        if (phone.matches && (now - last < 30 || now < quietAt)) { return; }
        var gap = now - last;
        var dt = Math.min(gap / 1000, 1 / 24);
        last = now;
        if (!full) { return; }
        clock += dt;

        if (clock > releaseAt) { portrait = false; releaseAt = Infinity; }
        form = Math.max(0, Math.min(1, form + (portrait ? dt / 0.5 : -dt / 1.5)));
        if (shock[3] >= 0) { shock[3] += dt; if (shock[3] > 1.6) { shock[3] = -1; } }
        if (now - pointer.seen > 40) { pointer.vx *= 0.8; pointer.vy *= 0.8; }

        look(dt);
        advance(dt);
        render(Math.exp(-dt / 0.055));

        /* A machine that cannot keep up gets fewer particles, then fewer pixels. */
        if (gap < 1000) { slow += gap; frames++; }
        if (frames === 50 || slow > 3000) {
            if (slow / frames > (phone.matches ? 48 : 23)) {
                if (live > COUNT / 4) { live = live * 0.6 | 0; }
                else if (sharpness > 0.6) { sharpness *= 0.75; fit(); }
            }
            slow = frames = 0;
        }
    }

    function start() {
        if (!frame && onScreen && !reduce) { last = performance.now(); frame = requestAnimationFrame(tick); }
    }

    /* ---- Input ---- */

    function clipOf(e) {
        var box = canvas.getBoundingClientRect();
        return [(e.clientX - box.left) / box.width * 2 - 1, 1 - (e.clientY - box.top) / box.height * 2];
    }

    function kick(at) {
        if (reduce) { return; }
        at = at || [stage[2], stage[3]];
        /* The point under the pointer, on the plane through the centre, back in world space. */
        var x = (at[0] - stage[2]) / stage[0] * DISTANCE, y = (at[1] - stage[3]) / stage[1] * DISTANCE;
        shock = [view[0] * x + view[1] * y, view[3] * x + view[4] * y, view[6] * x + view[7] * y, 0];
    }

    hero.addEventListener('pointermove', function (e) {
        if (reduce || e.pointerType === 'touch') { return; }
        var at = clipOf(e), now = performance.now(), gap = Math.max(8, now - pointer.seen) / 1000;
        if (pointer.x < 5 && gap < 0.2) {
            var vx = (at[0] - pointer.x) / stage[0] * DISTANCE / gap, vy = (at[1] - pointer.y) / stage[1] * DISTANCE / gap;
            var most = Math.min(1, 5 / (Math.hypot(vx, vy) + 1e-4));
            pointer.vx += (vx * most - pointer.vx) * 0.4;
            pointer.vy += (vy * most - pointer.vy) * 0.4;
        }
        pointer.x = at[0]; pointer.y = at[1]; pointer.seen = now;
        pointer.aimX = at[0]; pointer.aimY = -at[1];
    }, { passive: true });
    hero.addEventListener('pointerleave', function () {
        pointer.x = pointer.y = 9; pointer.vx = pointer.vy = pointer.aimX = pointer.aimY = 0;
    });
    hero.addEventListener('click', function (e) {
        if (e.target.closest('a, button') || String(window.getSelection())) { return; }
        kick(clipOf(e));
    });
    ['scroll', 'touchmove'].forEach(function (type) {
        window.addEventListener(type, function () { quietAt = performance.now() + 260; }, { passive: true });
    });

    canvas.addEventListener('webglcontextlost', function (e) { e.preventDefault(); });
    canvas.addEventListener('webglcontextrestored', function () { build(); fit(); start(); });

    /* ---- Go ---- */

    build();
    new ResizeObserver(fit).observe(canvas);
    new IntersectionObserver(function (entries) {
        onScreen = entries[0].isIntersecting;
        start();
    }).observe(hero);

    /* Opening: noise, then the face while whoami prints, then the attractor for good. */
    var image = new Image();
    var chosen = false;
    image.onload = function () {
        readPortrait(image);
        if (goalData && !reduce && !chosen && clock < 1.5) { portrait = true; releaseAt = clock + 3.6; }
    };
    image.src = PORTRAIT;
    start();

    window.field = {
        names: Object.keys(SYSTEMS).concat('david'),
        count: COUNT,
        first: first,
        set: function (name) {
            chosen = true;
            releaseAt = Infinity;
            portrait = name === 'david' && !!goalData;
            if (SYSTEMS[name]) { system = SYSTEMS[name]; }
            if (reduce) { settle(); }
        },
        kick: function () { kick(); }
    };
})();
