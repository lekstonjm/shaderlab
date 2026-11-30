export const EXAMPLES: { title: string; code: string }[] = [
  {
    title: "Dégradé animé",
    code: `// Shader de départ : modifie-le ou demande à Claude !
void mainImage(out vec4 fragColor, in vec2 fragCoord)
{
    // Coordonnées normalisées (0 à 1)
    vec2 uv = fragCoord / iResolution.xy;

    // Couleur qui varie dans le temps
    vec3 col = 0.5 + 0.5 * cos(iTime + uv.xyx + vec3(0, 2, 4));

    fragColor = vec4(col, 1.0);
}
`,
  },
  {
    title: "Sphère raymarchée",
    code: `// Raymarching minimal d'une sphère éclairée
float map(vec3 p) {
    float sphere = length(p) - 1.0;
    float plane = p.y + 1.0;
    return min(sphere, plane);
}

vec3 normal(vec3 p) {
    vec2 e = vec2(1e-3, 0.0);
    return normalize(vec3(
        map(p + e.xyy) - map(p - e.xyy),
        map(p + e.yxy) - map(p - e.yxy),
        map(p + e.yyx) - map(p - e.yyx)));
}

void mainImage(out vec4 fragColor, in vec2 fragCoord)
{
    vec2 uv = (2.0 * fragCoord - iResolution.xy) / iResolution.y;
    float a = iTime * 0.4 + (iMouse.z > 0.0 ? iMouse.x / iResolution.x * 6.28 : 0.0);
    vec3 ro = vec3(3.5 * sin(a), 0.8, 3.5 * cos(a));
    vec3 fw = normalize(-ro);
    vec3 rt = normalize(cross(fw, vec3(0, 1, 0)));
    vec3 up = cross(rt, fw);
    vec3 rd = normalize(uv.x * rt + uv.y * up + 1.8 * fw);

    float t = 0.0;
    for (int i = 0; i < 128; i++) {
        float d = map(ro + rd * t);
        if (d < 1e-3 || t > 50.0) break;
        t += d;
    }

    vec3 col = vec3(0.6, 0.75, 0.95) - rd.y * 0.3;
    if (t < 50.0) {
        vec3 p = ro + rd * t;
        vec3 n = normal(p);
        vec3 l = normalize(vec3(0.6, 0.8, 0.4));
        float diff = max(dot(n, l), 0.0);
        vec3 base = p.y < -0.99 ? vec3(0.3 + 0.2 * mod(floor(p.x) + floor(p.z), 2.0)) : vec3(1.0, 0.45, 0.2);
        col = base * (0.15 + 0.85 * diff);
    }
    fragColor = vec4(pow(col, vec3(0.4545)), 1.0);
}
`,
  },
];
