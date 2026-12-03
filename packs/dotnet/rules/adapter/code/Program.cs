// The dotnet pack's side of the adapter contract (docs/ai-pipeline/proven-rules.md#the-adapter-contract): cases as JSON
// lines on stdin, exactly one result line per case on stdout, in order. A rule's adapter keeps this file as it is and
// adds Ops.cs, which runs one case's operations through the application's own entry points (Ops.Run). An operation the
// adapter does not know is an error result, never a dropped case.
using System.Text.Json.Nodes;

string line;
while ((line = Console.In.ReadLine()) != null)
{
    if (line.Trim().Length == 0) continue;
    var c = JsonNode.Parse(line);
    var id = c["id"]?.DeepClone();
    JsonObject result;
    try
    {
        result = new JsonObject { ["id"] = id, ["out"] = Ops.Run(c["ops"].AsArray()) };
    }
    catch (UnknownOperation e)
    {
        result = new JsonObject { ["id"] = id, ["error"] = e.Message };
    }
    Console.Out.WriteLine(result.ToJsonString());
}
return 0;

public class UnknownOperation(string name) : Exception($"unknown operation {name}");
