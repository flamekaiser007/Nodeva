const blenderScene = "import bpy; bpy.ops.wm.read_factory_settings(use_empty=True); bpy.ops.mesh.primitive_monkey_add(); bpy.ops.object.camera_add(location=(4,-4,3)); bpy.context.scene.camera=bpy.context.object; bpy.ops.object.light_add(type='AREA', location=(4,-4,5)); bpy.context.object.data.energy=500; bpy.context.scene.render.resolution_x=64; bpy.context.scene.render.resolution_y=64; bpy.context.scene.render.resolution_percentage=100; bpy.ops.render.render(write_still=False); print('Blender test render complete')"
const torchInference = "import torch; device='cuda' if torch.cuda.is_available() else 'cpu'; model=torch.nn.Linear(128,32).to(device); result=model(torch.randn(1,128,device=device)); print('PyTorch',torch.__version__,'device:',device,'output shape:',tuple(result.shape))"

const gpuTest = `python -u - <<'PYTHON'
import torch

if not torch.cuda.is_available():
    raise SystemExit("CUDA GPU unavailable. Check the provider's NVIDIA runtime and driver.")

device = torch.device("cuda:0")
print(f"GPU: {torch.cuda.get_device_name(device)}")
matrix = torch.ones((256, 256), dtype=torch.float32, device=device)
result = matrix @ matrix
torch.cuda.synchronize(device)
if not result.is_cuda or not torch.all(result == 256).item():
    raise SystemExit("GPU computation verification failed.")

print(f"PASS: CUDA matrix multiplication on {result.device}. Expected 256, got {result[0, 0].item():g}.")
PYTHON`

export const JOB_TEMPLATES = {
  custom: {
    id: 'custom', label: 'Custom job', description: 'Enter any container image and shell command.',
    commandFormat: 'shell',
  },
  python: {
    id: 'python', label: 'Python',
    description: 'Runs a small Python script to confirm the runtime is ready.',
    inputNote: 'This is a runtime check. Your own files and dependencies are not uploaded with the job.',
    commandFormat: 'shell',
    recommended: { cpu: 2, ram: 2, gpu: 'Not needed' },
    images: [{ label: 'Python 3.12 (CPU)', image: 'python:3.12-slim', useGpu: false,
      command: "python -c \"import platform; print('Python ready:', platform.python_version(), platform.machine())\"" }],
  },
  ffmpeg: {
    id: 'ffmpeg', label: 'FFmpeg video encoding',
    description: 'Encodes a generated 720p test pattern for three seconds.',
    inputNote: 'No video upload is needed for this demo. It uses a generated test pattern; uploaded media files are not supported yet.',
    commandFormat: 'args',
    recommended: { cpu: 4, ram: 4, gpu: 'Optional; NVIDIA CUDA image only' },
    images: [
      { label: 'FFmpeg 7.1 (CPU / libx264)', image: 'jrottenberg/ffmpeg:7.1-ubuntu', useGpu: false,
        command: '-hide_banner\n-f\nlavfi\n-i\ntestsrc=size=1280x720:rate=30\n-t\n3\n-c:v\nlibx264\n-preset\nultrafast\n-f\nnull\n-' },
      { label: 'FFmpeg 7.1 (NVIDIA NVENC)', image: 'jrottenberg/ffmpeg:7.1-nvidia', useGpu: true,
        command: '-hide_banner\n-f\nlavfi\n-i\ntestsrc=size=1280x720:rate=30\n-t\n3\n-c:v\nh264_nvenc\n-preset\np4\n-f\nnull\n-' },
    ],
  },
  blender: {
    id: 'blender', label: 'Blender rendering',
    description: 'Builds a tiny scene in memory and renders one 64 × 64 test frame.',
    inputNote: 'This demo creates its scene in memory. NODEVA currently shows job logs but does not return rendered files or accept .blend uploads.',
    commandFormat: 'args',
    recommended: { cpu: 4, ram: 8, gpu: 'Optional; NVIDIA CUDA image only' },
    images: [
      { label: 'Blender 3.3.1 (CPU)', image: 'nytimes/blender:3.3.1-cpu-ubuntu18.04', useGpu: false,
        command: `blender\n--background\n--python-expr\n${blenderScene}` },
      { label: 'Blender 3.3.1 (NVIDIA GPU)', image: 'nytimes/blender:3.3.1-gpu-ubuntu18.04', useGpu: true,
        command: `blender\n--background\n--python-expr\n${blenderScene}` },
    ],
  },
  'gpu-test': {
    id: 'gpu-test', label: 'GPU test (NVIDIA CUDA)',
    description: 'Prints the GPU name and verifies a matrix multiplication on the device.',
    inputNote: 'Look for GPU: and PASS: in the job output. If this image is missing, ask the provider to pull it first. The download can exceed the worker’s startup timeout.',
    commandFormat: 'shell',
    fixed: true,
    soloOnly: true,
    recommended: { cpu: 2, ram: 4, gpu: 'NVIDIA GPU with a CUDA 12.4-compatible driver' },
    images: [{
      label: 'PyTorch 2.5.1 + CUDA 12.4', image: 'pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime',
      useGpu: true, command: gpuTest,
    }],
  },
  inference: {
    id: 'inference', label: 'AI inference (PyTorch)',
    description: 'Runs a small linear-model inference and reports whether CUDA was used.',
    inputNote: 'This is a built-in demo model with random input, not your model or data. Model uploads and runtime downloads are not supported in this job flow.',
    commandFormat: 'shell',
    recommended: { cpu: 4, ram: 8, gpu: 'Optional NVIDIA GPU; 8 GB VRAM recommended' },
    images: [
      { label: 'PyTorch 2.14.1 + CUDA 12.6 (CPU or NVIDIA GPU; ~3.7 GB image)', image: 'pytorch/pytorch:2.14.1-cuda12.6-cudnn9-runtime', useGpu: false, gpuCapable: true,
        command: `python -c "${torchInference}"` },
    ],
  },
}

export function templateImage(templateId, image) {
  return JOB_TEMPLATES[templateId]?.images?.find((option) => option.image === image)
}

export function buildJobCommand(templateId, command) {
  if (JOB_TEMPLATES[templateId]?.commandFormat === 'args') {
    return command.split('\n').map((arg) => arg.trim()).filter(Boolean)
  }
  return ['/bin/sh', '-c', command]
}

export function canRunTemplate(templateId, image, command, gpuAvailable) {
  if (!image.trim() || !command.trim()) return false
  const option = templateImage(templateId, image)
  if (JOB_TEMPLATES[templateId]?.fixed && (!option || option.command !== command)) return false
  return !(option?.useGpu && !gpuAvailable)
}
