export async function downloadJson(filename: string, value: unknown) {
  const safeFilename = filename.replace(/[\\/:*?"<>|]+/g, "-")
  const jsonText = `${JSON.stringify(value, null, 2)}\n`
  const nativeSave = window.kaDesktopBridge?.saveJsonFile
  if (nativeSave) {
    const response = await nativeSave({ suggestedName: safeFilename, jsonText })
    if (response?.ok === false) throw new Error(response.error?.message || "桌面文件保存失败")
    const result = response?.ok === true ? response.data : response
    if (!result || typeof result.saved !== "boolean") throw new Error("桌面文件保存回执无效")
    return {
      saved: result.saved,
      fileName: typeof result.fileName === "string" ? result.fileName : safeFilename,
    }
  }

  const blob = new Blob([jsonText], { type: "application/json" })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = safeFilename
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 0)
  return { saved: true, fileName: safeFilename }
}
