// Prints the text Vision reads on a screenshot, one line per text block.
// Usage: swiftc -o screen-text screen-text.swift && ./screen-text <image.png>
import AppKit
import Vision

guard CommandLine.arguments.count == 2,
  let image = NSImage(contentsOfFile: CommandLine.arguments[1]),
  let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil)
else {
  FileHandle.standardError.write("Usage: screen-text <image.png>\n".data(using: .utf8)!)
  exit(2)
}
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
try VNImageRequestHandler(cgImage: cgImage).perform([request])
for observation in request.results ?? [] {
  if let text = observation.topCandidates(1).first?.string { print(text) }
}
