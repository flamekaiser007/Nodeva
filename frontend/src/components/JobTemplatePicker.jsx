import { JOB_TEMPLATES, templateImage } from './jobTemplates'

export default function JobTemplatePicker({
  templateId, setTemplateId, image, setImage, command, setCommand,
  useGpu, setUseGpu, gpuAvailable, verifiedPair = false,
}) {
  const template = JOB_TEMPLATES[templateId] ?? JOB_TEMPLATES.custom
  const selectedImage = templateImage(templateId, image)
  const requirements = template.recommended

  function selectTemplate(id) {
    setTemplateId(id)
    const next = JOB_TEMPLATES[id]
    const imageOption = next.images?.[0]
    if (imageOption) {
      setImage(imageOption.image)
      setCommand(imageOption.command)
      setUseGpu(imageOption.useGpu)
    }
  }

  function selectImage(nextImage) {
    setImage(nextImage)
    const option = templateImage(templateId, nextImage)
    if (option) {
      setCommand(option.command)
      setUseGpu(option.useGpu)
    }
  }

  return (
    <div className="grid gap-3 rounded-lg border border-neutral-200 bg-neutral-50 p-3">
      <label className="text-sm">
        <span className="font-medium text-neutral-700">Ready-to-run template</span>
        <select value={templateId} onChange={(e) => selectTemplate(e.target.value)}
          className="mt-1 w-full rounded border border-neutral-300 bg-white px-2 py-2">
          {Object.values(JOB_TEMPLATES).filter((item) => !(verifiedPair && item.soloOnly)).map((item) => (
            <option key={item.id} value={item.id}>{item.label}</option>
          ))}
        </select>
      </label>

      {templateId !== 'custom' && (
        <>
          <p className="text-sm text-neutral-600">{template.description}</p>
          <label className="text-sm">
            <span className="font-medium text-neutral-700">Compatible container image</span>
            {template.images.length > 1 ? (
              <select value={selectedImage ? image : '__custom__'} onChange={(e) => {
                if (e.target.value === '__custom__') { setImage(''); return }
                selectImage(e.target.value)
              }}
                className="mt-1 w-full rounded border border-neutral-300 bg-white px-2 py-2 font-mono text-xs">
                <option value="__custom__">Custom image</option>
                {template.images.map((option) => (
                  <option key={option.image} value={option.image}>{option.label} — {option.image}</option>
                ))}
              </select>
            ) : (
              <input value={image} readOnly={template.fixed} onChange={(e) => setImage(e.target.value)}
                className="mt-1 w-full rounded border border-neutral-300 bg-white px-2 py-2 font-mono text-xs" />
            )}
            {template.images.length > 1 && !selectedImage && (
              <input value={image} onChange={(e) => setImage(e.target.value)} placeholder="owner/image:tag"
                className="mt-1 w-full rounded border border-neutral-300 bg-white px-2 py-2 font-mono text-xs" />
            )}
          </label>
          {requirements && (
            <div className="rounded border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-950">
              <strong>Suggested resources:</strong> {requirements.cpu} CPU cores · {requirements.ram} GB RAM · GPU: {requirements.gpu}.
              {' '}Use a listing with these resources; choosing a template does not change the active reservation's limits.
            </div>
          )}
          {template.inputNote && <p className="text-xs text-amber-800">{template.inputNote}</p>}
          {selectedImage?.gpuCapable || selectedImage?.useGpu ? (
            <p className="text-xs text-neutral-500">The GPU container presets here target NVIDIA CUDA. AMD and Intel GPUs need a matching custom image and compatible provider runtime.</p>
          ) : null}
          {templateId !== 'custom' && template.commandFormat === 'args' && (
            <p className="text-xs text-neutral-500">One container argument per line. The selected image provides the executable.</p>
          )}
        </>
      )}

      <label className="text-sm">
        <span className="font-medium text-neutral-700">
          {template.commandFormat === 'args' ? 'Container arguments' : 'Command (shell)'}
        </span>
        {template.commandFormat === 'args' ? (
          <textarea rows={templateId === 'blender' ? 3 : 7} value={command} onChange={(e) => setCommand(e.target.value)}
            className="mt-1 w-full rounded border border-neutral-300 bg-white px-2 py-2 font-mono text-xs" />
        ) : (
          <textarea rows={template.fixed ? 6 : 2} value={command} readOnly={template.fixed} onChange={(e) => setCommand(e.target.value)}
            className="mt-1 w-full rounded border border-neutral-300 bg-white px-2 py-2 font-mono text-xs" />
        )}
      </label>

      <label className={`flex items-start gap-2 rounded border p-3 text-sm ${gpuAvailable ? 'border-emerald-200 bg-emerald-50' : 'border-neutral-200 bg-white'}`}>
        <input type="checkbox" checked={useGpu} disabled={!gpuAvailable || (selectedImage && !selectedImage.gpuCapable)}
          onChange={(e) => setUseGpu(e.target.checked)} className="mt-1" />
        <span>
          <strong>Use the provider's GPU</strong>
          <span className="block text-xs text-neutral-600">
            {!gpuAvailable
              ? template.fixed ? 'Choose a reservation with a compatible NVIDIA GPU to run this test.' : 'This reservation has no reported GPU; select a CPU image.'
              : selectedImage?.useGpu
                ? 'This image targets NVIDIA CUDA. It needs a compatible NVIDIA GPU and driver on the provider machine.'
                : selectedImage?.gpuCapable
                  ? 'This PyTorch image can run on CPU or NVIDIA CUDA. GPU mode needs a compatible NVIDIA driver on the provider machine; the image is about 3.7 GB.'
                : selectedImage
                  ? 'This template image is CPU-only. Choose a GPU image above to enable GPU use.'
                  : 'The custom image must include support for the provider GPU vendor.'}
          </span>
        </span>
      </label>
    </div>
  )
}
